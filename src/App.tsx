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
  const [metadataURI, setMetadataURI] = useState(() => `${window.location.origin}${import.meta.env.BASE_URL}metadata.json`);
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
    if (!window.ethereum) throw new Error("MetaMask tidak ditemukan. Install ekstensi MetaMask dulu.");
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
    run("connect", async () => {
      if (!window.ethereum) throw new Error("MetaMask tidak ditemukan. Install ekstensi MetaMask dulu.");
      const accounts = (await window.ethereum.request({ method: "eth_requestAccounts" })) as string[];
      if (!accounts[0]) throw new Error("Tidak ada akun yang dipilih di MetaMask.");
      const addr = getAddress(accounts[0]);
      setAccount(addr);
      await switchToGiwa();
      await refreshBalance(addr);
      setNotice(`Terhubung: ${short(addr)} di GIWA Sepolia (testnet).`);
    });

  /** Send a prepared tx via the connected wallet, track it, wait for receipt. */
  const sendTx = async (label: string, tx: { to: Address; data: Hex; value?: bigint }) => {
    if (!account || !walletClient) throw new Error("Connect wallet dulu.");
    if (chainId !== GIWA_CHAIN_ID) throw new Error("Jaringan salah — pindah ke GIWA Sepolia dulu.");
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
    if (receipt.status !== "success") throw new Error(`${label} gagal di chain (reverted). Hash: ${hash}`);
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
    run("register-config", async () => {
      if (!account) throw new Error("Connect wallet dulu.");
      const plan = parseConfigDocument(buildConfigDocument(account));
      if (plan.registry.toLowerCase() !== launchContracts.configRegistry.toLowerCase()) {
        throw new Error("Registry di dokumen Config tidak sama dengan deployment SDK.");
      }
      const block = await verifyCore();
      // Simulate exactly what will be signed (eth_call from the operator).
      await publicClient.call({ account, to: plan.transaction.to, data: plan.transaction.data, blockNumber: block });
      const receipt = await sendTx("Register Config", { to: plan.transaction.to, data: plan.transaction.data });
      const createdConfig = parseAmmoraV4ConfigCreatedReceipt(receipt, launchContracts.configRegistry);
      localStorage.setItem("upinpad.configId", createdConfig.configId.toString());
      setConfigIdInput(createdConfig.configId.toString());
      setNotice(`Config #${createdConfig.configId} terdaftar. Hash: ${createdConfig.configHash.slice(0, 18)}…`);
      await loadConfig(createdConfig.configId);
    });

  const loadConfig = async (id: bigint) => {
    const block = await publicClient.getBlockNumber();
    const snapshot = await getAmmoraV4ConfigAtBlock(publicClient, launchContracts.configRegistry, id, block);
    setConfig(snapshot);
    return snapshot;
  };

  const loadConfigFromInput = () =>
    run("load-config", async () => {
      if (!/^\d+$/.test(configIdInput.trim())) throw new Error("Config ID harus angka.");
      const snapshot = await loadConfig(BigInt(configIdInput.trim()));
      setNotice(
        `Config #${snapshot.configId} dimuat — ${snapshot.enabled ? "enabled" : "DISABLED"}, owner ${short(snapshot.identity.owner)}.`,
      );
    });

  // ---- Step 2: create token ----------------------------------------------------
  const createToken = () =>
    run("create-token", async () => {
      if (!account) throw new Error("Connect wallet dulu.");
      if (!/^\d+$/.test(configIdInput.trim())) throw new Error("Isi Config ID dulu (langkah 1).");
      if (!tokenName.trim() || !tokenSymbol.trim() || !metadataURI.trim()) {
        throw new Error("Nama, simbol, dan metadata URI wajib diisi.");
      }
      const configId = BigInt(configIdInput.trim());
      await verifyCore();
      const snapshot = await loadConfig(configId);
      if (!snapshot.enabled) throw new Error(`Config #${configId} disabled, tidak bisa launch.`);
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
        throw new Error("Receipt launch tidak cocok dengan Config yang dipilih.");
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
      throw new Error("Curve ini bukan dari factory/fee policy Ammora V4 yang terverifikasi.");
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
    run("load-curve", async () => {
      if (!isAddress(curveInput.trim())) throw new Error("Alamat curve tidak valid.");
      const state = await loadCurve(getAddress(curveInput.trim()));
      setNotice(`Curve dimuat — status ${state.status === 1 ? "Active" : state.status}, config #${state.configId}.`);
    });

  const amountInRaw = (): bigint => {
    const decimals = direction === "buy" ? 18 : baseDecimals;
    const raw = parseUnits(amount.trim() || "0", decimals);
    if (raw <= 0n) throw new Error("Jumlah harus lebih dari 0.");
    return raw;
  };

  const getQuote = () =>
    run("quote", async () => {
      if (!isAddress(curveInput.trim())) throw new Error("Isi alamat curve dulu.");
      const curve = getAddress(curveInput.trim());
      const state = curveState ?? (await loadCurve(curve));
      if (state.status !== 1) throw new Error(`Curve status ${state.status} — tidak aktif untuk trading.`);
      const block = await publicClient.getBlockNumber();
      const raw = amountInRaw();
      const q = await curveClient(curve).quoteExactInputAtBlock(raw, direction === "sell", block);
      const fill = classifyAmmoraV4ExactInputFill(q, direction === "sell");
      setQuote({ ...q, fillKind: fill.kind });
      if (fill.kind !== "full") {
        setError(
          fill.kind === "graduation-boundary"
            ? "Quote menyentuh batas graduation — kecilkan jumlah buy (threshold Config ini cuma 0.000001 WETH)."
            : `Quote ${fill.kind} — kecilkan jumlah atau refresh.`,
        );
      }
    });

  const wrapEth = () =>
    run("wrap", async () => {
      if (!account || !walletClient) throw new Error("Connect wallet dulu.");
      const raw = parseEther(amount.trim() || "0");
      if (raw <= 0n) throw new Error("Jumlah wrap harus lebih dari 0.");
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
      if (receipt.status !== "success") throw new Error("Wrap gagal.");
      setNotice(`Wrap ${amount} test ETH → WETH selesai.`);
      if (isAddress(curveInput.trim())) await loadCurve(getAddress(curveInput.trim()));
      void refreshBalance(account);
    });

  const executeTrade = () =>
    run("trade", async () => {
      if (!account || !walletClient) throw new Error("Connect wallet dulu.");
      if (!isAddress(curveInput.trim())) throw new Error("Isi alamat curve dulu.");
      const curve = getAddress(curveInput.trim());
      const state = curveState ?? (await loadCurve(curve));
      if (state.status !== 1) throw new Error(`Curve status ${state.status} — tidak aktif.`);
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
      if (fill.kind !== "full") throw new Error(`Quote ${fill.kind} — trade dibatalkan, kecilkan jumlah.`);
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
        if (approveReceipt.status !== "success") throw new Error("Approve gagal.");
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
        `${direction === "buy" ? "Buy" : "Sell"} sukses — keluar ${formatUnits(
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
    <div className="page">
      <header className="hero">
        <div>
          <p className="eyebrow">Ammora Season 2 · Builder Mission</p>
          <h1>🪁 Upin Pad</h1>
          <p className="sub">
            Launchpad testnet di <strong>GIWA Sepolia</strong>, dibangun dengan{" "}
            <strong>Ammora SDK 0.4.2</strong>. Register Config → launch token → trade di bonding curve.
            Semua transaksi ditandatangani wallet kamu sendiri.
          </p>
          <p className="warn">
            ⚠️ TESTNET SAJA — token di sini tidak bernilai. Jangan pakai wallet utama, jangan pernah
            masukkan seed phrase/private key ke situs mana pun.
          </p>
        </div>
        <div className="wallet card">
          {!hasWallet ? (
            <p>MetaMask tidak terdeteksi. Install ekstensi MetaMask, lalu refresh.</p>
          ) : !account ? (
            <button className="primary" onClick={connect} disabled={!!busy}>
              Connect MetaMask
            </button>
          ) : (
            <>
              <p>
                <strong>{short(account)}</strong>
                <br />
                {wrongNetwork ? (
                  <span className="bad">Jaringan salah (chain {chainId})</span>
                ) : (
                  <span className="ok">GIWA Sepolia · 91342</span>
                )}
                <br />
                Saldo: {balance === null ? "…" : `${formatEther(balance)} test ETH`}
              </p>
              {wrongNetwork && (
                <button className="primary" onClick={() => run("switch", switchToGiwa)} disabled={!!busy}>
                  Pindah ke GIWA Sepolia
                </button>
              )}
              {balance === 0n && (
                <p className="hint">
                  Saldo 0 — klaim faucet gratis:{" "}
                  <a href="https://faucet.giwa.io" target="_blank" rel="noreferrer">
                    faucet.giwa.io
                  </a>{" "}
                  /{" "}
                  <a href="https://faucet.lambda256.io/giwa-sepolia" target="_blank" rel="noreferrer">
                    lambda256
                  </a>
                </p>
              )}
            </>
          )}
        </div>
      </header>

      {error && <div className="banner error">❌ {error}</div>}
      {notice && <div className="banner ok">✅ {notice}</div>}
      {busy && <div className="banner">⏳ {busy}… cek pop-up MetaMask / tunggu konfirmasi chain.</div>}

      <main className="grid">
        <section className="card">
          <h2>1 · Launch Config</h2>
          <p>
            Config adalah kebijakan launch on-chain (supply, curve, fee, graduation). Upin Pad memakai
            ekonomi contoh resmi Ammora (test profile: creation fee 0, threshold graduation 0.000001 WETH)
            dengan semua recipient = wallet kamu.
          </p>
          <ul className="mono small">
            <li>Registry: {short(launchContracts.configRegistry)}</li>
            <li>Factory: {short(launchContracts.factory)}</li>
            <li>Quote token: WETH {short(WETH)}</li>
          </ul>
          <button className="primary" onClick={registerConfig} disabled={!account || wrongNetwork || !!busy}>
            Register Config saya
          </button>
          <div className="row">
            <input
              placeholder="Config ID (mis. 12)"
              value={configIdInput}
              onChange={(e) => setConfigIdInput(e.target.value)}
              inputMode="numeric"
            />
            <button onClick={loadConfigFromInput} disabled={!!busy}>
              Muat Config
            </button>
          </div>
          {config && (
            <ul className="mono small">
              <li>Config #{config.configId.toString()} · {config.enabled ? "enabled" : "disabled"}</li>
              <li>Owner: {short(config.identity.owner)}</li>
              <li>
                Supply: {formatUnits(config.config.totalSupply, config.config.tokenDecimals)} token (
                {config.config.tokenDecimals} decimals)
              </li>
              <li>Creation fee: {formatEther(config.config.poolCreationFee)} ETH</li>
              <li>Graduation threshold: {formatEther(config.config.migrationQuoteThreshold)} WETH</li>
            </ul>
          )}
        </section>

        <section className="card">
          <h2>2 · Launch Token</h2>
          <label>
            Nama token
            <input value={tokenName} onChange={(e) => setTokenName(e.target.value)} maxLength={64} />
          </label>
          <label>
            Simbol
            <input value={tokenSymbol} onChange={(e) => setTokenSymbol(e.target.value)} maxLength={12} />
          </label>
          <label>
            Metadata URI
            <input value={metadataURI} onChange={(e) => setMetadataURI(e.target.value)} />
          </label>
          <button className="primary" onClick={createToken} disabled={!account || wrongNetwork || !!busy}>
            Launch token
          </button>
          {created && (
            <ul className="mono small">
              <li>
                Token:{" "}
                <a href={`${EXPLORER_URL}/address/${created.token}`} target="_blank" rel="noreferrer">
                  {short(created.token)}
                </a>
              </li>
              <li>
                Curve:{" "}
                <a href={`${EXPLORER_URL}/address/${created.curve}`} target="_blank" rel="noreferrer">
                  {short(created.curve)}
                </a>
              </li>
            </ul>
          )}
        </section>

        <section className="card wide">
          <h2>3 · Trade di Bonding Curve</h2>
          <div className="row">
            <input
              placeholder="Alamat curve 0x…"
              value={curveInput}
              onChange={(e) => setCurveInput(e.target.value)}
              className="mono"
            />
            <button onClick={loadCurveFromInput} disabled={!!busy}>
              Muat curve
            </button>
          </div>
          {curveState && (
            <ul className="mono small">
              <li>
                {baseSymbol} · status {statusLabel(curveState.status)} · config #{curveState.configId.toString()}
              </li>
              <li>
                Reserve: {formatUnits(curveState.baseReserve, baseDecimals)} {baseSymbol} /{" "}
                {formatEther(curveState.quoteReserve)} WETH
              </li>
              <li>Fee saat ini: {curveState.currentFeeBps} bps</li>
              {account && (
                <li>
                  Saldo kamu: {wethBalance === null ? "…" : formatEther(wethBalance)} WETH ·{" "}
                  {baseBalance === null ? "…" : formatUnits(baseBalance, baseDecimals)} {baseSymbol}
                </li>
              )}
            </ul>
          )}
          <div className="row">
            <button className={direction === "buy" ? "primary" : ""} onClick={() => setDirection("buy")}>
              Buy (WETH → token)
            </button>
            <button className={direction === "sell" ? "primary" : ""} onClick={() => setDirection("sell")}>
              Sell (token → WETH)
            </button>
          </div>
          <label>
            Jumlah {direction === "buy" ? "WETH" : baseSymbol}
            <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" />
          </label>
          <p className="hint">
            Config test ini threshold graduation-nya cuma 0.000001 WETH — buy test yang aman: 0.0000005 WETH.
            Buy memakai WETH: wrap dulu kalau saldo WETH kurang. Approval selalu exact amount, tidak pernah unlimited.
          </p>
          <div className="row">
            <button onClick={getQuote} disabled={!!busy}>
              Quote
            </button>
            {direction === "buy" && (
              <button onClick={wrapEth} disabled={!account || wrongNetwork || !!busy}>
                Wrap {amount || "0"} ETH → WETH
              </button>
            )}
            <button className="primary" onClick={executeTrade} disabled={!account || wrongNetwork || !!busy}>
              {direction === "buy" ? "Buy" : "Sell"} (approve exact + swap)
            </button>
          </div>
          {quote && (
            <ul className="mono small">
              <li>
                Quote: {formatUnits(quote.amountIn, direction === "buy" ? 18 : baseDecimals)}{" "}
                {direction === "buy" ? "WETH" : baseSymbol} →{" "}
                {formatUnits(quote.amountOut, direction === "buy" ? baseDecimals : 18)}{" "}
                {direction === "buy" ? baseSymbol : "WETH"}
              </li>
              <li>
                Fill: {quote.fillKind} · fee {formatUnits(quote.fee, direction === "buy" ? 18 : baseDecimals)} ·
                block {quote.asOfBlock.toString()}
              </li>
            </ul>
          )}
        </section>

        <section className="card wide">
          <h2>Transaksi</h2>
          {txs.length === 0 ? (
            <p className="hint">Belum ada transaksi sesi ini.</p>
          ) : (
            <ul className="mono small">
              {txs.map((t) => (
                <li key={t.hash}>
                  {t.status === "pending" ? "⏳" : t.status === "confirmed" ? "✅" : "❌"} {t.label} —{" "}
                  <a href={`${EXPLORER_URL}/tx/${t.hash}`} target="_blank" rel="noreferrer">
                    {short(t.hash)}
                  </a>
                </li>
              ))}
            </ul>
          )}
          <p className="hint">
            Dibangun untuk Ammora Season 2 Builder Mission dengan @ammora-protocol/sdk@0.4.2 ·{" "}
            <a href="https://docs.ammora.org/guides/launchpad" target="_blank" rel="noreferrer">
              panduan resmi
            </a>{" "}
            · testnet, tanpa nilai ekonomi.
          </p>
        </section>
      </main>
    </div>
  );
}
