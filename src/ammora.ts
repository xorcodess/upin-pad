/**
 * Upin Pad — Ammora integration layer.
 *
 * Built on the official Ammora SDK 0.4.2 launchpad guide:
 * https://docs.ammora.org/guides/launchpad
 *
 * Deployment: GIWA Sepolia (chain 91342), SDK "auto-route" V4 deployment
 * (`giwaSepoliaAutoRouteDeployment`). All contract addresses below come from
 * that SDK deployment object — nothing is hand-invented.
 *
 * The launch Config economics are the official example document
 * (src/launch/config-document.example.json in the Ammora examples project),
 * with every recipient replaced by the connected operator wallet. It is a
 * small testnet test profile: pool creation fee 0, migration quote
 * threshold 0.000001 WETH, so test buys must stay below that threshold.
 */
import {
  ammoraLaunchConfigRegistryV4Abi,
  assertAmmoraV4Config,
  buildCreateAmmoraV4Config,
  giwaSepoliaAutoRouteDeployment,
  type AmmoraV4Config,
  type AmmoraV4Segment,
} from "@ammora-protocol/sdk";
import {
  createPublicClient,
  defineChain,
  getAddress,
  http,
  isAddress,
  zeroAddress,
  type AbiParameter,
  type Address,
} from "viem";

export const GIWA_CHAIN_ID = 91342;
export const RPC_URL = "https://sepolia-rpc.giwa.io";
export const EXPLORER_URL = "https://sepolia-explorer.giwa.io";

export const giwaSepolia = defineChain({
  id: GIWA_CHAIN_ID,
  name: "GIWA Sepolia",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
  blockExplorers: { default: { name: "GIWA Sepolia Explorer", url: EXPLORER_URL } },
  testnet: true,
});

export const deployment = giwaSepoliaAutoRouteDeployment;
export const launchContracts = deployment.contracts.launch;
export const WETH = deployment.contracts.tokens.wrappedNative;

export const coreAddresses = {
  configRegistry: launchContracts.configRegistry,
  launchFactory: launchContracts.factory,
  graduationAdapter: launchContracts.graduationAdapter,
  feePolicy: launchContracts.feePolicy,
} as const;

/** Read-only client. The GIWA public RPC is slow, so use a generous timeout. */
export const publicClient = createPublicClient({
  chain: giwaSepolia,
  transport: http(RPC_URL, { timeout: 30_000, retryCount: 1, retryDelay: 2_000 }),
});

/**
 * Official example Config document (economics unchanged), with the example
 * operator address replaced by the connected wallet at registration time.
 * Source: Ammora examples `src/launch/config-document.example.json`.
 */
const EXAMPLE_OPERATOR = "0x13cD27a6E337097dB858C9C4FA472FbAd2F2c637";

export function buildConfigDocument(operator: Address) {
  const doc = {
    schemaVersion: 1,
    chainId: GIWA_CHAIN_ID,
    registry: launchContracts.configRegistry,
    configOwner: operator,
    config: {
      quoteToken: WETH,
      partnerRecipient: operator,
      poolCreationFee: "0",
      totalSupply: "1010204081633",
      tokenDecimals: 9,
      startSqrtPrice: "2608763565087129600",
      cliffFeeBps: 100,
      creatorShareOfNonProtocolBps: 3000,
      feeNumberOfPeriods: 0,
      feePeriodFrequency: 0,
      feeReductionFactorBps: 0,
      feeSchedulerMode: 0,
      rateLimiterEnabled: false,
      rateLimiterFeeIncrementBps: 0,
      rateLimiterDuration: 0,
      rateLimiterReferenceAmount: "0",
      dynamicFeeEnabled: false,
      maxVolatilityAccumulator: 0,
      variableFeeControl: 0,
      dynamicFeeBinStepBps: 0,
      dynamicFeeFilterPeriod: 0,
      dynamicFeeDecayPeriod: 0,
      dynamicFeeReductionFactorBps: 0,
      dynamicFeeBinStepQ64: "0",
      collectFeeMode: 0,
      enableFirstSwapWithMinFee: false,
      migrationQuoteThreshold: "1000000000000",
      migrationBaseThreshold: "10204081633",
      leftoverReceiver: operator,
      migrationQuoteFeeBps: 0,
      creatorMigrationFeeShareBps: 0,
      postMigrationFeeBps: 100,
      postMigrationCompoundingFeeBps: 0,
      postMigrationCollectFeeMode: 0,
      migrationMode: 0,
      postMigrationSqrtMinPrice: "2608763565087129600",
      postMigrationSqrtMaxPrice: "260876356504598328492",
      postMigrationLiquidity: "2662003637844866653812166171386",
      liquidityDistribution: {
        partner: operator,
        partnerUnlockedBps: 0,
        partnerPermanentLockedBps: 6250,
        creatorPermanentLockedBps: 3750,
        partnerVesting: {
          allocationBps: 0,
          bpsPerPeriod: 0,
          numberOfPeriods: 0,
          periodFrequency: 0,
          cliffDuration: 0,
        },
        creatorVesting: {
          allocationBps: 0,
          bpsPerPeriod: 0,
          numberOfPeriods: 0,
          periodFrequency: 0,
          cliffDuration: 0,
        },
      },
      lockedBaseVesting: {
        cliffUnlockAmount: "0",
        amountPerPeriod: "0",
        numberOfPeriods: 0,
        frequency: "0",
        cliffDuration: "0",
      },
      postMigrationFeeNumberOfPeriods: 0,
      postMigrationFeePeriodFrequency: 0,
      postMigrationFeeReductionFactorBps: 0,
      postMigrationFeeSchedulerMode: 0,
      activationDelay: 0,
      activationType: 0,
    },
    segments: [
      {
        lowerSqrtPrice: "2608763565087129600",
        upperSqrtPrice: "130438178252299164246",
        liquidity: "2662003637844866653812166171386",
      },
    ],
  };
  // Guard: the example operator must never leak into a real registration.
  if (JSON.stringify(doc).includes(EXAMPLE_OPERATOR) && operator !== EXAMPLE_OPERATOR) {
    throw new Error("Config document still contains the example operator address");
  }
  return doc;
}

/**
 * Config document parser adapted from the official Ammora examples
 * (`src/launch/config-document.ts`): the published contract ABI is the
 * schema; large integers are JSON decimal strings, small ones safe numbers.
 */
const object = (value: unknown, names: readonly string[], label: string): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  const result = value as Record<string, unknown>;
  if (Object.keys(result).length !== names.length || names.some((name) => !(name in result))) {
    throw new Error(`${label} requires exactly: ${names.join(", ")}`);
  }
  return result;
};

const parse = (parameter: AbiParameter, value: unknown, label: string): unknown => {
  if (parameter.type === "tuple[]" && "components" in parameter) {
    if (!Array.isArray(value) || !value.length) throw new Error(`${label} must be a nonempty array`);
    return value.map((item, i) => parse({ ...parameter, type: "tuple" }, item, `${label}[${i}]`));
  }
  if (parameter.type === "tuple" && "components" in parameter) {
    const input = object(value, parameter.components.map((p) => p.name!), label);
    return Object.fromEntries(parameter.components.map((p) => [p.name, parse(p, input[p.name!], `${label}.${p.name}`)]));
  }
  if (parameter.type === "address") {
    if (typeof value !== "string" || !isAddress(value, { strict: true })) throw new Error(`${label} must be an address`);
    return getAddress(value);
  }
  if (parameter.type === "bool") {
    if (typeof value !== "boolean") throw new Error(`${label} must be boolean`);
    return value;
  }
  const match = /^uint(\d+)$/.exec(parameter.type);
  if (!match) throw new Error(`Unsupported schema type ${parameter.type}`);
  const bits = Number(match[1]);
  if (bits <= 48) {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || BigInt(value) >= 1n << BigInt(bits)) {
      throw new Error(`${label} must be a uint${bits} number`);
    }
    return value;
  }
  if (typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value) || BigInt(value) >= 1n << BigInt(bits)) {
    throw new Error(`${label} must be a uint${bits} decimal string`);
  }
  return BigInt(value);
};

export const parseConfigDocument = (value: unknown) => {
  const input = object(value, ["schemaVersion", "chainId", "registry", "configOwner", "config", "segments"], "document");
  if (input.schemaVersion !== 1 || typeof input.chainId !== "number" || !Number.isSafeInteger(input.chainId) || input.chainId <= 0) {
    throw new Error("Invalid schemaVersion/chainId");
  }
  const abi = ammoraLaunchConfigRegistryV4Abi.find((f) => f.type === "function" && f.name === "createConfig")!;
  const config = parse(abi.inputs[0], input.config, "config") as AmmoraV4Config;
  const segments = parse(abi.inputs[1], input.segments, "segments") as readonly AmmoraV4Segment[];
  const configOwner = parse({ type: "address" }, input.configOwner, "configOwner") as Address;
  const registry = parse({ type: "address" }, input.registry, "registry") as Address;
  if (configOwner === zeroAddress || registry === zeroAddress) throw new Error("Owner/registry must be nonzero");
  assertAmmoraV4Config(config, segments);
  const transaction = { to: registry, ...buildCreateAmmoraV4Config(config, segments, configOwner) };
  return { chainId: input.chainId, registry, configOwner, config, segments, transaction };
};
