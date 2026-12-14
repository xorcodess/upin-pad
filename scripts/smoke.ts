/**
 * Read-only smoke test against GIWA Sepolia. No keys, no transactions sent.
 * 1. Deployment core verification (verifyAmmoraV4CoreAtBlock)
 * 2. Next Config ID read
 * 3. eth_call simulation of registering the Upin Pad Config from a dummy
 *    operator address (proves the exact tx the app asks bos to sign is valid)
 *
 * Run: npx tsx scripts/smoke.ts   (tsx is a dev tool; not needed by the app)
 */
import {
  getAmmoraV4NextConfigId,
  verifyAmmoraV4CoreAtBlock,
} from "@ammora-protocol/sdk";
import { buildConfigDocument, coreAddresses, launchContracts, parseConfigDocument, publicClient } from "../src/ammora";

const DUMMY_OPERATOR = "0x1111111111111111111111111111111111111111" as const;

const block = await publicClient.getBlockNumber();
console.log("block", block.toString());

await verifyAmmoraV4CoreAtBlock(publicClient, coreAddresses, block);
console.log("verifyAmmoraV4CoreAtBlock OK");

const nextId = await getAmmoraV4NextConfigId(publicClient, launchContracts.configRegistry, block);
console.log("nextConfigId", nextId.toString());

const plan = parseConfigDocument(buildConfigDocument(DUMMY_OPERATOR));
console.log("config document parsed + assertAmmoraV4Config OK, tx to", plan.transaction.to);

await publicClient.call({
  account: DUMMY_OPERATOR,
  to: plan.transaction.to,
  data: plan.transaction.data,
  blockNumber: block,
});
console.log("eth_call simulate createConfig OK (no tx sent)");
