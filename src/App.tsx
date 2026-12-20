import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AMMORA_FEE_POLICY_VERSION,
  AmmoraV4LaunchCurveClient,
  ammoraLaunchFactoryV4Abi,
  buildCreateAmmoraV4Launch,
  classifyAmmoraV4ExactInputFill,
  getAmmoraV4ConfigAtBlock,
  parseAmmoraV4ConfigCreatedReceipt,
  parseAmmoraV4LaunchCreatedReceipt,
  parseAmmoraV4SwapReceipt,
  verifyAmmoraV4CoreAtBlock,
  type AmmoraV4ConfigSnapshot,
  type AmmoraV4ExactInputQuote,
  type AmmoraV4LaunchCurveState,
} from "@ammora-protocol/sdk";
import {
  createWalletClient,
  custom,
  erc20Abi,
  formatEther,
  formatUnits,
  getAddress,
  isAddress,
  parseAbi,
  parseEther,
  parseUnits,
  zeroAddress,
  type Address,
  type Hash,
  type Hex,
} from "viem";
import {
  EXPLORER_URL,
  GIWA_CHAIN_ID,
  RPC_URL,
  WETH,
  buildConfigDocument,
  coreAddresses,
  giwaSepolia,
  launchContracts,
  parseConfigDocument,
  publicClient,
} from "./ammora";

type Eip1193 = {
  request: (args: { method: string; params?: unknown }) => Promise<unknown>;
  on?: (event: string, handler: (...args: never[]) => void) => void;
  removeListener?: (event: string, handler: (...args: never[]) => void) => void;
};

declare global {
  interface Window {
    ethereum?: Eip1193;
  }
}

type TxEntry = { label: string; hash: Hash; status: "pending" | "confirmed" | "failed" };

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const errMsg = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0] : String(e));

export default function App() {
  const [account, setAccount] = useState<Address | null>(null);
  const [chainId, setChainId] = useState<number | null>(null);
  const [balance, setBalance] = useState<bigint | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [txs, setTxs] = useState<TxEntry[]>([]);

  const [configIdInput, setConfigIdInput] = useState(() => localStorage.getItem("upinpad.configId") ?? "");
  const [config, setConfig] = useState<AmmoraV4ConfigSnapshot | null>(null);

  const [tokenName, setTokenName] = useState("Upin Test Token");
  const [tokenSymbol, setTokenSymbol] = useState("UPIN");
  const [metadataURI, setMetadataURI] = useState(
    () => `${window.location.origin}${import.meta.env.BASE_URL}metadata.json`,
  );
  const [created, setCreated] = useState<{ token: Address; curve: Address } | null>(null);

  const [curveInput, setCurveInput] = useState(() => localStorage.getItem("upinpad.curve") ?? "");
  const [curveState, setCurveState] = useState<AmmoraV4LaunchCurveState | null>(null);
  const [baseDecimals, setBaseDecimals] = useState(9);
  const [baseSymbol, setBaseSymbol] = useState("TOKEN");
  const [direction, setDirection] = useState<"buy" | "sell">("buy");
  const [amount, setAmount] = useState("0.0000005");
  const [quote, setQuote] = useState<(AmmoraV4ExactInputQuote & { fillKind: string }) | null>(null);
  const [wethBalance, setWethBalance] = useState<bigint | null>(null);
  const [baseBalance, setBaseBalance] = useState<bigint | null>(null);

  const hasWallet = typeof window !== "undefined" && !!window.ethereum;
  const wrongNetwork = account !== null && chainId !== null && chainId !== GIWA_CHAIN_ID;

  const walletClient = useMemo(() => {
    if (!window.ethereum) return null;
    return createWalletClient({ chain: giwaSepolia, transport: custom(window.ethereum) });
  }, []);

  const refreshBalance = useCallback(async (addr: Address) => {
    try {
      setBalance(await publicClient.getBalance({ address: addr }));
    } catch {
      setBalance(null);
    }
  }, []);

  useEffect(() => {
    if (!window.ethereum?.on) return;
    const onAccounts = (accounts: string[]) => {
      const next = accounts[0] ? getAddress(accounts[0]) : null;
      setAccount(next);
      if (next) void refreshBalance(next);
    };
    const onChain = (hex: string) => setChainId(parseInt(hex, 16));
    window.ethereum.on("accountsChanged", onAccounts as never);
    window.ethereum.on("chainChanged", onChain as never);
    return () => {
      window.ethereum?.removeListener?.("accountsChanged", onAccounts as never);
      window.ethereum?.removeListener?.("chainChanged", onChain as never);
    };
  }, [refreshBalance]);

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    setNotice(null);
    try {
      await fn();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(null);
    }
  };

  const switchToGiwa = async () => {
    if (!window.ethereum) throw new Error("MetaMask not found. Install the MetaMask extension first.");
    try {
      await window.ethereum.request({
        method: "wallet_switchEthereumChain",
        params: [{ chainId: `0x${GIWA_CHAIN_ID.toString(16)}` }],
      });
    } catch (e) {
      const code = (e as { code?: number }).code;
      if (code !== 4902) throw e;
      await window.ethereum.request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: `0x${GIWA_CHAIN_ID.toString(16)}`,
            chainName: "GIWA Sepolia",
            nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
            rpcUrls: [RPC_URL],
            blockExplorerUrls: [EXPLORER_URL],
          },
        ],
      });
    }
    setChainId(GIWA_CHAIN_ID);
  };

  const connect = () =>
    run("Connecting", async () => {
      if (!window.ethereum) throw new Error("MetaMask not found. Install the MetaMask extension first.");
      const accounts = (await window.ethereum.request({ method: "eth_requestAccounts" })) as string[];
      if (!accounts[0]) throw new Error("No account selected in MetaMask.");
      const addr = getAddress(accounts[0]);
      setAccount(addr);
      await switchToGiwa();
      await refreshBalance(addr);
      setNotice(`Connected: ${short(addr)} on GIWA Sepolia (testnet).`);
    });

  /** Send a prepared tx via the connected wallet, track it, wait for receipt. */
  const sendTx = async (label: string, tx: { to: Address; data: Hex; value?: bigint }) => {
    if (!account || !walletClient) throw new Error("Connect your wallet first.");
    if (chainId !== GIWA_CHAIN_ID) throw new Error("Wrong network — switch to GIWA Sepolia first.");
    const hash = await walletClient.sendTransaction({
      account,
      chain: giwaSepolia,
      to: tx.to,
      data: tx.data,
      value: tx.value ?? 0n,
    });
    setTxs((prev) => [{ label, hash, status: "pending" }, ...prev]);
    const receipt = await publicClient.waitForTransactionReceipt({
      hash,
      timeout: 180_000,
      pollingInterval: 4_000,
    });
    setTxs((prev) =>
      prev.map((t) => (t.hash === hash ? { ...t, status: receipt.status === "success" ? "confirmed" : "failed" } : t)),
    );
    if (receipt.status !== "success") throw new Error(`${label} failed on-chain (reverted). Hash: ${hash}`);
    void refreshBalance(account);
    return receipt;
  };

  const verifyCore = async () => {
    const block = await publicClient.getBlockNumber();
    await verifyAmmoraV4CoreAtBlock(publicClient, coreAddresses, block);
    return block;
  };

  // ---- Step 1: register Config -------------------------------------------------
  const registerConfig = () =>
    run("Registering Config", async () => {
      if (!account) throw new Error("Connect your wallet first.");
      const plan = parseConfigDocument(buildConfigDocument(account));
      if (plan.registry.toLowerCase() !== launchContracts.configRegistry.toLowerCase()) {
        throw new Error("The registry in the Config document does not match the SDK deployment.");
      }
      const block = await verifyCore();
      // Simulate exactly what will be signed (eth_call from the operator).
      await publicClient.call({ account, to: plan.transaction.to, data: plan.transaction.data, blockNumber: block });
      const receipt = await sendTx("Register Config", { to: plan.transaction.to, data: plan.transaction.data });
      const createdConfig = parseAmmoraV4ConfigCreatedReceipt(receipt, launchContracts.configRegistry);
      localStorage.setItem("upinpad.configId", createdConfig.configId.toString());
      setConfigIdInput(createdConfig.configId.toString());
      setNotice(`Config #${createdConfig.configId} registered. Hash: ${createdConfig.configHash.slice(0, 18)}…`);
      await loadConfig(createdConfig.configId);
    });

  const loadConfig = async (id: bigint) => {
    const block = await publicClient.getBlockNumber();
    const snapshot = await getAmmoraV4ConfigAtBlock(publicClient, launchContracts.configRegistry, id, block);
    setConfig(snapshot);
    return snapshot;
  };

  const loadConfigFromInput = () =>
    run("Loading Config", async () => {
      if (!/^\d+$/.test(configIdInput.trim())) throw new Error("Config ID must be a number.");
      const snapshot = await loadConfig(BigInt(configIdInput.trim()));
      setNotice(
        `Config #${snapshot.configId} loaded — ${snapshot.enabled ? "enabled" : "DISABLED"}, owner ${short(snapshot.identity.owner)}.`,
      );
    });

  // ---- Step 2: create token ----------------------------------------------------
  const createToken = () =>
    run("Creating token", async () => {
      if (!account) throw new Error("Connect your wallet first.");
      if (!/^\d+$/.test(configIdInput.trim())) throw new Error("Enter a Config ID first (step 1).");
      if (!tokenName.trim() || !tokenSymbol.trim() || !metadataURI.trim()) {
        throw new Error("Name, symbol, and metadata URI are required.");
      }
      const configId = BigInt(configIdInput.trim());
      await verifyCore();
      const snapshot = await loadConfig(configId);
      if (!snapshot.enabled) throw new Error(`Config #${configId} is disabled and cannot launch.`);
      const tx = buildCreateAmmoraV4Launch(
        {
          name: tokenName.trim(),
          symbol: tokenSymbol.trim().toUpperCase(),
          metadataURI: metadataURI.trim(),
          creatorMetadataURI: metadataURI.trim(),
          tokenDecimals: snapshot.config.tokenDecimals,
        },
        configId,
        snapshot.config.poolCreationFee,
      );
      await publicClient.call({ account, to: launchContracts.factory, data: tx.data, value: tx.value });
      const receipt = await sendTx("Create token", { to: launchContracts.factory, data: tx.data, value: tx.value });
      const launch = parseAmmoraV4LaunchCreatedReceipt(receipt, launchContracts.factory);
      if (launch.configId !== configId || launch.configHash !== snapshot.configHash) {
        throw new Error("The launch receipt does not match the selected Config.");
      }
      setCreated({ token: launch.token, curve: launch.curve });
      setCurveInput(launch.curve);
      localStorage.setItem("upinpad.curve", launch.curve);
      setNotice(`Token ${tokenSymbol.toUpperCase()} live. Curve: ${short(launch.curve)}`);
      await loadCurve(launch.curve);
    });

  // ---- Step 3: trade on the curve ---------------------------------------------
  const curveClient = (curve: Address) =>
    new AmmoraV4LaunchCurveClient(publicClient, curve, {
      launchFactory: launchContracts.factory,
      feePolicy: launchContracts.feePolicy,
    });

  const loadCurve = async (curve: Address) => {
    const block = await verifyCore();
    const sdk = curveClient(curve);
    const state = await sdk.getStateAtBlock(block);
    // Authenticate: curve must belong to the reviewed factory + fee policy.
    const factoryToken = await publicClient.readContract({
      address: launchContracts.factory,
      abi: ammoraLaunchFactoryV4Abi,
      functionName: "tokenForCurve",
      args: [curve],
      blockNumber: block,
    });
    if (
      factoryToken === zeroAddress ||
      factoryToken.toLowerCase() !== state.baseToken.toLowerCase() ||
      state.feePolicy.toLowerCase() !== launchContracts.feePolicy.toLowerCase() ||
      state.feePolicyVersion !== AMMORA_FEE_POLICY_VERSION
    ) {
      throw new Error("This curve is not from the verified Ammora V4 factory/fee policy.");
    }
    setCurveState(state);
    setQuote(null);
    const [decimals, symbol] = await Promise.all([
      publicClient.readContract({ address: state.baseToken, abi: erc20Abi, functionName: "decimals" }),
      publicClient.readContract({ address: state.baseToken, abi: erc20Abi, functionName: "symbol" }).catch(() => "TOKEN"),
    ]);
    setBaseDecimals(decimals);
    setBaseSymbol(symbol);
    if (account) {
      const [w, b] = await Promise.all([
        publicClient.readContract({ address: WETH, abi: erc20Abi, functionName: "balanceOf", args: [account] }),
        publicClient.readContract({ address: state.baseToken, abi: erc20Abi, functionName: "balanceOf", args: [account] }),
      ]);
      setWethBalance(w);
      setBaseBalance(b);
    }
    return state;
  };

  const loadCurveFromInput = () =>
    run("Loading curve", async () => {
      if (!isAddress(curveInput.trim())) throw new Error("Invalid curve address.");
      const state = await loadCurve(getAddress(curveInput.trim()));
      setNotice(`Curve loaded — status ${state.status === 1 ? "Active" : state.status}, config #${state.configId}.`);
    });

  const amountInRaw = (): bigint => {
    const decimals = direction === "buy" ? 18 : baseDecimals;
    const raw = parseUnits(amount.trim() || "0", decimals);
    if (raw <= 0n) throw new Error("Amount must be greater than 0.");
    return raw;
  };

  const getQuote = () =>
    run("Fetching quote", async () => {
      if (!isAddress(curveInput.trim())) throw new Error("Enter a curve address first.");
      const curve = getAddress(curveInput.trim());
      const state = curveState ?? (await loadCurve(curve));
      if (state.status !== 1) throw new Error(`Curve status ${state.status} — not active for trading.`);
      const block = await publicClient.getBlockNumber();
      const raw = amountInRaw();
      const q = await curveClient(curve).quoteExactInputAtBlock(raw, direction === "sell", block);
      const fill = classifyAmmoraV4ExactInputFill(q, direction === "sell");
      setQuote({ ...q, fillKind: fill.kind });
      if (fill.kind !== "full") {
        setError(
          fill.kind === "graduation-boundary"
            ? "Quote hits the graduation boundary — reduce the buy amount (this Config threshold is only 0.000001 WETH)."
            : `Quote ${fill.kind} — reduce the amount or refresh.`,
        );
      }
    });

  const wrapEth = () =>
    run("Wrapping ETH", async () => {
      if (!account || !walletClient) throw new Error("Connect your wallet first.");
      const raw = parseEther(amount.trim() || "0");
      if (raw <= 0n) throw new Error("Wrap amount must be greater than 0.");
      const hash = await walletClient.writeContract({
        account,
        chain: giwaSepolia,
        address: WETH,
        abi: parseAbi(["function deposit() payable"]),
        functionName: "deposit",
        value: raw,
      });
      setTxs((prev) => [{ label: "Wrap ETH → WETH", hash, status: "pending" }, ...prev]);
      const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 180_000, pollingInterval: 4_000 });
      setTxs((prev) =>
        prev.map((t) => (t.hash === hash ? { ...t, status: receipt.status === "success" ? "confirmed" : "failed" } : t)),
      );
      if (receipt.status !== "success") throw new Error("Wrap failed.");
      setNotice(`Wrapped ${amount} test ETH → WETH.`);
      if (isAddress(curveInput.trim())) await loadCurve(getAddress(curveInput.trim()));
      void refreshBalance(account);
    });

  const executeTrade = () =>
    run("Executing trade", async () => {
      if (!account || !walletClient) throw new Error("Connect your wallet first.");
      if (!isAddress(curveInput.trim())) throw new Error("Enter a curve address first.");
      const curve = getAddress(curveInput.trim());
      const state = curveState ?? (await loadCurve(curve));
      if (state.status !== 1) throw new Error(`Curve status ${state.status} — not active.`);
      const raw = amountInRaw();
      const plan = await curveClient(curve).planSwapExactInput({
        includedAmountIn: raw,
        baseForQuote: direction === "sell",
        allowPartialFill: false,
        slippageBps: 100,
        recipient: account,
        deadline: BigInt(Math.floor(Date.now() / 1000) + 600),
      });
      const fill = classifyAmmoraV4ExactInputFill(plan.quote, direction === "sell");
      if (fill.kind !== "full") throw new Error(`Quote ${fill.kind} — trade cancelled, reduce the amount.`);
      // Exact approval only, and only if current allowance is insufficient.
      const req = plan.approvalRequirement;
      const allowance = await publicClient.readContract({
        address: req.token,
        abi: erc20Abi,
        functionName: "allowance",
        args: [account, req.spender],
      });
      if (allowance < req.amount) {
        const approveHash = await walletClient.writeContract({
          account,
          chain: giwaSepolia,
          address: req.token,
          abi: erc20Abi,
          functionName: "approve",
          args: [req.spender, req.amount],
        });
        setTxs((prev) => [{ label: "Approve (exact amount)", hash: approveHash, status: "pending" }, ...prev]);
        const approveReceipt = await publicClient.waitForTransactionReceipt({
          hash: approveHash,
          timeout: 180_000,
          pollingInterval: 4_000,
        });
        setTxs((prev) =>
          prev.map((t) =>
            t.hash === approveHash
              ? { ...t, status: approveReceipt.status === "success" ? "confirmed" : "failed" }
              : t,
          ),
        );
        if (approveReceipt.status !== "success") throw new Error("Approval failed.");
      }
      // Simulate the exact swap before asking for a signature.
      await publicClient.call({
        account,
        to: plan.transaction.to,
        data: plan.transaction.data,
        value: plan.transaction.value ?? 0n,
      });
      const receipt = await sendTx(direction === "buy" ? "Buy token" : "Sell token", plan.transaction);
      const swap = parseAmmoraV4SwapReceipt(receipt, curve, {
        trader: account,
        recipient: account,
        baseForQuote: direction === "sell",
        requestedAmountIn: raw,
        minimumAmountOut: plan.quote.minimumAmountOut,
      });
      setNotice(
        `${direction === "buy" ? "Buy" : "Sell"} succeeded — received ${formatUnits(
          swap.amountOut,
          direction === "buy" ? baseDecimals : 18,
        )} ${direction === "buy" ? baseSymbol : "WETH"}.`,
      );
      await loadCurve(curve);
    });

  const statusLabel = (s: number) =>
    s === 1 ? "Active" : s === 2 ? "Ready to migrate" : s === 3 ? "Migrated" : `Status ${s}`;

  const busyRef = useRef(busy);
  busyRef.current = busy;

  return (
    <div className="shell">
      <header className="topbar">
        <a className="brand" href="#top" aria-label="Upin Pad">
          <span className="brand-mark" aria-hidden="true">
            U
          </span>
          <span className="brand-name">Upin Pad</span>
        </a>
        <nav className="nav" aria-label="Main navigation">
          <a className="nav-link active" href="#launch">
            Launch
          </a>
          <a className="nav-link" href="#trade">
            Trade
          </a>
        </nav>
        <span className="badge testnet">
          <span className="dot amber" aria-hidden="true" />
          GIWA Sepolia Testnet
        </span>
        <div className="topbar-spacer" />
        {!hasWallet ? (
          <span className="wallet-note">MetaMask not detected</span>
        ) : !account ? (
          <button className="connect-btn" onClick={connect} disabled={!!busy}>
            Connect wallet
          </button>
        ) : (
          <div className="wallet-chip">
            <span className="wallet-balance">
              {balance === null ? "Loading balance…" : `${formatEther(balance)} test ETH`}
            </span>
            <span className="wallet-address">
              <span className={`dot ${wrongNetwork ? "rose" : "lime"}`} aria-hidden="true" />
              {short(account)}
            </span>
            {wrongNetwork && (
              <button className="connect-btn small" onClick={() => run("Switching network", switchToGiwa)} disabled={!!busy}>
                Switch to GIWA Sepolia
              </button>
            )}
          </div>
        )}
      </header>

      <div className="page" id="top">
        <section className="hero">
          <div className="hero-copy">
            <p className="eyebrow">Ammora Season 2 · Builder Mission</p>
            <h1>
              Launch token.
              <br />
              Trade on the <span className="accent">bonding curve</span>.
            </h1>
            <p className="lede">
              A testnet launchpad on GIWA Sepolia, built with the Ammora SDK 0.4.2. Register a Config,
              launch a token, then buy and sell on the curve — every transaction is signed by your own wallet.
            </p>
            <div className="stats-strip">
              <div className="stat">
                <span className="stat-value">91342</span>
                <span className="stat-label">Chain · GIWA Sepolia</span>
              </div>
              <div className="stat">
                <span className="stat-value">0.4.2</span>
                <span className="stat-label">Ammora SDK</span>
              </div>
              <div className="stat">
                <span className="stat-value">0 ETH</span>
                <span className="stat-label">Creation fee</span>
              </div>
              <div className="stat">
                <span className="stat-value">0.000001</span>
                <span className="stat-label">Graduation · WETH</span>
              </div>
            </div>
          </div>
          <div className="curve-card" aria-hidden="true">
            <div className="curve-card-head">
              <span>Bonding curve</span>
              <span className="curve-card-note">price rises as supply is bought</span>
            </div>
            <svg className="curve-svg" viewBox="0 0 320 180" role="img" aria-label="Bonding curve shape illustration">
              <defs>
                <linearGradient id="curveFill" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#a3e635" stopOpacity="0.28" />
                  <stop offset="100%" stopColor="#a3e635" stopOpacity="0.02" />
                </linearGradient>
              </defs>
              {[36, 72, 108, 144].map((y) => (
                <line key={y} x1="8" x2="312" y1={y} y2={y} className="curve-grid" />
              ))}
              <path
                d="M8,164 C80,160 140,148 190,122 C240,96 282,58 312,18 L312,172 L8,172 Z"
                fill="url(#curveFill)"
              />
              <path
                d="M8,164 C80,160 140,148 190,122 C240,96 282,58 312,18"
                fill="none"
                stroke="#a3e635"
                strokeWidth="2.5"
                strokeLinecap="round"
              />
              <circle cx="190" cy="122" r="4" fill="#0a0a0b" stroke="#a3e635" strokeWidth="2" />
              <circle cx="312" cy="18" r="4" fill="#a3e635" />
            </svg>
            <div className="curve-axis">
              <span>supply sold</span>
              <span>graduation</span>
            </div>
          </div>
        </section>

        <div className="banner warning">
          <span className="banner-tag">Testnet</span>
          <span>
            <strong>Testnet only</strong> — tokens here have no value. Do not use your main wallet, and never
            enter a seed phrase or private key on any website.
          </span>
        </div>

        {!hasWallet && (
          <div className="banner">
            <span className="banner-tag">Wallet</span>
            <span>MetaMask not detected. Install the MetaMask extension, then refresh this page.</span>
          </div>
        )}
        {account && wrongNetwork && (
          <div className="banner error">
            <span className="banner-tag">Network</span>
            <span>
              Your wallet is connected to chain {chainId}. Switch to <strong>GIWA Sepolia (91342)</strong> to
              continue.
            </span>
          </div>
        )}
        {account && balance === 0n && (
          <div className="banner">
            <span className="banner-tag">Faucet</span>
            <span>
              Test ETH balance is 0 — claim free faucet funds at{" "}
              <a href="https://faucet.giwa.io" target="_blank" rel="noreferrer">
                faucet.giwa.io
              </a>{" "}
              or{" "}
              <a href="https://faucet.lambda256.io/giwa-sepolia" target="_blank" rel="noreferrer">
                faucet.lambda256.io
              </a>
              .
            </span>
          </div>
        )}
        {error && (
          <div className="banner error">
            <span className="banner-tag">Error</span>
            <span>{error}</span>
          </div>
        )}
        {notice && (
          <div className="banner success">
            <span className="banner-tag">Success</span>
            <span>{notice}</span>
          </div>
        )}
        {busy && (
          <div className="banner">
            <span className="spinner" aria-hidden="true" />
            <span>{busy} — check the MetaMask pop-up or wait for on-chain confirmation.</span>
          </div>
        )}

        <main className="layout">
          <div className="column-main" id="launch">
            <section className="card">
              <div className="card-head">
                <span className="step">1</span>
                <div>
                  <h2>Launch Config</h2>
                  <p className="card-sub">On-chain launch policy: supply, curve, fees, graduation.</p>
                </div>
              </div>
              <p className="card-text">
                Upin Pad uses the official Ammora example economics (test profile: creation fee 0, graduation
                threshold 0.000001 WETH) with every recipient set to your wallet.
              </p>
              <div className="data">
                <div className="data-row">
                  <span className="data-key">Config Registry</span>
                  <span className="data-value">{short(launchContracts.configRegistry)}</span>
                </div>
                <div className="data-row">
                  <span className="data-key">Launch Factory</span>
                  <span className="data-value">{short(launchContracts.factory)}</span>
                </div>
                <div className="data-row">
                  <span className="data-key">Quote token</span>
                  <span className="data-value">WETH {short(WETH)}</span>
                </div>
              </div>
              <button
                className="primary full"
                onClick={registerConfig}
                disabled={!account || wrongNetwork || !!busy}
              >
                Register my Config
              </button>
              <div className="divider">
                <span>or load an existing one</span>
              </div>
              <div className="row">
                <input
                  placeholder="Config ID (e.g. 12)"
                  value={configIdInput}
                  onChange={(e) => setConfigIdInput(e.target.value)}
                  inputMode="numeric"
                  aria-label="Config ID"
                />
                <button onClick={loadConfigFromInput} disabled={!!busy}>
                  Load Config
                </button>
              </div>
              {config && (
                <div className="data">
                  <div className="data-row">
                    <span className="data-key">Config</span>
                    <span className="data-value">
                      #{config.configId.toString()} ·{" "}
                      {config.enabled ? <span className="ok">enabled</span> : <span className="bad">disabled</span>}
                    </span>
                  </div>
                  <div className="data-row">
                    <span className="data-key">Owner</span>
                    <span className="data-value">{short(config.identity.owner)}</span>
                  </div>
                  <div className="data-row">
                    <span className="data-key">Supply</span>
                    <span className="data-value">
                      {formatUnits(config.config.totalSupply, config.config.tokenDecimals)} token (
                      {config.config.tokenDecimals} decimals)
                    </span>
                  </div>
                  <div className="data-row">
                    <span className="data-key">Creation fee</span>
                    <span className="data-value">{formatEther(config.config.poolCreationFee)} ETH</span>
                  </div>
                  <div className="data-row">
                    <span className="data-key">Graduation threshold</span>
                    <span className="data-value">{formatEther(config.config.migrationQuoteThreshold)} WETH</span>
                  </div>
                </div>
              )}
            </section>

            <section className="card">
              <div className="card-head">
                <span className="step">2</span>
                <div>
                  <h2>Create token</h2>
                  <p className="card-sub">Created through the Launch Factory using the Config ID from step 1.</p>
                </div>
              </div>

              <div className="token-preview">
                <span className="token-tile" aria-hidden="true">
                  {(tokenSymbol.trim().slice(0, 2) || "UP").toUpperCase()}
                </span>
                <div className="token-preview-meta">
                  <div className="token-preview-name">
                    <span className="token-name-text">{tokenName.trim() || "Token name"}</span>
                    <span className="token-preview-symbol">${(tokenSymbol.trim() || "SYMBOL").toUpperCase()}</span>
                  </div>
                  <div className="token-preview-uri">{metadataURI.trim() || "metadata URI"}</div>
                </div>
                <span className="pill preview">Preview</span>
              </div>

              <div className="field-grid">
                <label className="field">
                  <span className="field-label">Token name</span>
                  <input value={tokenName} onChange={(e) => setTokenName(e.target.value)} maxLength={64} />
                </label>
                <label className="field">
                  <span className="field-label">Symbol</span>
                  <input
                    value={tokenSymbol}
                    onChange={(e) => setTokenSymbol(e.target.value)}
                    maxLength={12}
                    className="uppercase"
                  />
                </label>
              </div>
              <label className="field">
                <span className="field-label">Metadata URI</span>
                <input value={metadataURI} onChange={(e) => setMetadataURI(e.target.value)} className="mono" />
              </label>
              <button className="primary full" onClick={createToken} disabled={!account || wrongNetwork || !!busy}>
                Launch token
              </button>
              {created && (
                <div className="data">
                  <div className="data-row">
                    <span className="data-key">Token</span>
                    <span className="data-value">
                      <a href={`${EXPLORER_URL}/address/${created.token}`} target="_blank" rel="noreferrer">
                        {short(created.token)}
                      </a>
                    </span>
                  </div>
                  <div className="data-row">
                    <span className="data-key">Curve</span>
                    <span className="data-value">
                      <a href={`${EXPLORER_URL}/address/${created.curve}`} target="_blank" rel="noreferrer">
                        {short(created.curve)}
                      </a>
                    </span>
                  </div>
                </div>
              )}
            </section>

            <section className="card">
              <div className="card-head">
                <div>
                  <h2>Transactions</h2>
                  <p className="card-sub">Activity from this session, with explorer links.</p>
                </div>
                <span className="card-head-note">{txs.length} tx</span>
              </div>
              {txs.length === 0 ? (
                <p className="empty">No transactions yet this session.</p>
              ) : (
                <div className="tx-list">
                  {txs.map((t) => (
                    <div className="tx-row" key={t.hash}>
                      <span className={`pill ${t.status}`}>
                        <span className="dot" aria-hidden="true" />
                        {t.status === "pending" ? "Pending" : t.status === "confirmed" ? "Confirmed" : "Failed"}
                      </span>
                      <span className="tx-label">{t.label}</span>
                      <a className="tx-hash" href={`${EXPLORER_URL}/tx/${t.hash}`} target="_blank" rel="noreferrer">
                        {short(t.hash)}
                      </a>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>

          <aside className="column-trade" id="trade">
            <section className="card trade-card">
              <div className="card-head">
                <span className="step">3</span>
                <div>
                  <h2>Trade</h2>
                  <p className="card-sub">Buy and sell on the bonding curve.</p>
                </div>
                {curveState && (
                  <span className={`pill ${curveState.status === 1 ? "confirmed" : "pending"}`}>
                    <span className="dot" aria-hidden="true" />
                    {statusLabel(curveState.status)}
                  </span>
                )}
              </div>

              <div className="row">
                <input
                  placeholder="Curve address 0x…"
                  value={curveInput}
                  onChange={(e) => setCurveInput(e.target.value)}
                  className="mono"
                  aria-label="Curve address"
                />
                <button onClick={loadCurveFromInput} disabled={!!busy}>
                  Load
                </button>
              </div>

              {curveState ? (
                <>
                  <div className="trade-token">
                    <span className="token-tile small" aria-hidden="true">
                      {baseSymbol.slice(0, 2).toUpperCase()}
                    </span>
                    <div className="token-preview-meta">
                      <div className="token-preview-name">
                        <span className="token-name-text">{baseSymbol}</span>
                        <span className="token-preview-symbol">config #{curveState.configId.toString()}</span>
                      </div>
                      <div className="token-preview-uri">curve {short(curveInput.trim())}</div>
                    </div>
                  </div>
                  <div className="trade-stats">
                    <div className="trade-stat">
                      <span className="stat-label">Reserve token</span>
                      <span className="trade-stat-value">
                        {formatUnits(curveState.baseReserve, baseDecimals)} {baseSymbol}
                      </span>
                    </div>
                    <div className="trade-stat">
                      <span className="stat-label">Reserve quote</span>
                      <span className="trade-stat-value">{formatEther(curveState.quoteReserve)} WETH</span>
                    </div>
                    <div className="trade-stat">
                      <span className="stat-label">Current fee</span>
                      <span className="trade-stat-value">{curveState.currentFeeBps} bps</span>
                    </div>
                    <div className="trade-stat">
                      <span className="stat-label">Your balance</span>
                      <span className="trade-stat-value">
                        {account
                          ? `${wethBalance === null ? "…" : formatEther(wethBalance)} WETH · ${
                              baseBalance === null ? "…" : formatUnits(baseBalance, baseDecimals)
                            } ${baseSymbol}`
                          : "—"}
                      </span>
                    </div>
                  </div>
                  {config && config.config.migrationQuoteThreshold > 0n && (
                    <div className="graduation">
                      <div className="graduation-head">
                        <span>Graduation progress</span>
                        <span className="mono">
                          {formatEther(curveState.quoteReserve)} /{" "}
                          {formatEther(config.config.migrationQuoteThreshold)} WETH
                        </span>
                      </div>
                      <div className="progress" role="progressbar" aria-label="Graduation progress">
                        <span
                          style={{
                            width: `${Math.min(
                              100,
                              Number((curveState.quoteReserve * 100n) / config.config.migrationQuoteThreshold),
                            )}%`,
                          }}
                        />
                      </div>
                    </div>
                  )}
                </>
              ) : (
                <p className="empty">
                  Load a curve address to see reserves, fees, and balances. The curve fills in automatically
                  after you launch a token.
                </p>
              )}

              <div className="segmented" role="group" aria-label="Trade direction">
                <button
                  className={direction === "buy" ? "active buy" : ""}
                  onClick={() => setDirection("buy")}
                  aria-pressed={direction === "buy"}
                >
                  Buy
                </button>
                <button
                  className={direction === "sell" ? "active sell" : ""}
                  onClick={() => setDirection("sell")}
                  aria-pressed={direction === "sell"}
                >
                  Sell
                </button>
              </div>

              <label className="amount-box">
                <span className="field-label">Amount</span>
                <span className="amount-row">
                  <input
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    inputMode="decimal"
                    aria-label={`Amount in ${direction === "buy" ? "WETH" : baseSymbol}`}
                  />
                  <span className="amount-suffix">{direction === "buy" ? "WETH" : baseSymbol}</span>
                </span>
                <span className="amount-route">
                  {direction === "buy" ? `WETH → ${baseSymbol}` : `${baseSymbol} → WETH`}
                </span>
              </label>

              <p className="hint">
                This test Config has a graduation threshold of only 0.000001 WETH — a safe test buy is
                0.0000005 WETH. Buys use WETH: wrap first if your WETH balance is short. Approvals are always
                for the exact amount, never unlimited.
              </p>

              {quote && (
                <div className="quote-box">
                  <div className="quote-main">
                    {formatUnits(quote.amountIn, direction === "buy" ? 18 : baseDecimals)}{" "}
                    {direction === "buy" ? "WETH" : baseSymbol}
                    <span className="quote-arrow">→</span>
                    <strong>
                      {formatUnits(quote.amountOut, direction === "buy" ? baseDecimals : 18)}{" "}
                      {direction === "buy" ? baseSymbol : "WETH"}
                    </strong>
                  </div>
                  <div className="quote-meta">
                    Fill {quote.fillKind} · fee{" "}
                    {formatUnits(quote.fee, direction === "buy" ? 18 : baseDecimals)} · block{" "}
                    {quote.asOfBlock.toString()}
                  </div>
                </div>
              )}

              <div className="trade-actions">
                <button onClick={getQuote} disabled={!!busy}>
                  Quote
                </button>
                {direction === "buy" && (
                  <button onClick={wrapEth} disabled={!account || wrongNetwork || !!busy}>
                    Wrap {amount || "0"} ETH → WETH
                  </button>
                )}
              </div>
              <button
                className={`cta ${direction}`}
                onClick={executeTrade}
                disabled={!account || wrongNetwork || !!busy}
              >
                {direction === "buy" ? "Buy" : "Sell"} · approve exact + swap
              </button>
            </section>
          </aside>
        </main>
      </div>

      <footer className="footer">
        <span>Upin Pad — Ammora Season 2 Builder Mission</span>
        <span>
          @ammora-protocol/sdk@0.4.2 ·{" "}
          <a href="https://docs.ammora.org/guides/launchpad" target="_blank" rel="noreferrer">
            official guide
          </a>{" "}
          · testnet, no economic value
        </span>
      </footer>
    </div>
  );
}
