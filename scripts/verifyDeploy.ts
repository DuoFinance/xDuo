import fs from "fs";
import path from "path";
import hre, { ethers } from "hardhat";
import {
  X_LEGACY_FILE,
  X_MODE_FILES,
  findUiDeployedContractsDir,
  loadDeployedAddresses,
  xModeForNetwork,
} from "./xContracts";

/**
 * Verify NeoX core + launch deployment sync:
 *   1. deployed.<network>.json FACTORY/ROUTER/BONDING are valid;
 *   2. DUOLAUNCH_FACTORY/DUOLAUNCH_ROUTER are valid when the record has them;
 *   3. on-chain code exists (enabled by default, disable with `--offline`);
 *   4. Router.factory == FACTORY, DuoLaunchRouter.factory == DUOLAUNCH_FACTORY,
 *      DuoLaunch.uniswapFactory == the launch factory,
 *      DuoLaunchFactory.duoLaunch == BONDING, DuoLaunch.weth == WGAS;
 *   5. ui-v2 x_contracts.<mode>.json exactly matches the deployed record,
 *      including the launch factory/router addresses;
 *   6. ui-v2 x_contracts.json must equal the selfnet record.
 *
 * Usage: npx hardhat run scripts/verifyDeploy.ts --network <anvil|neoxTestnet|neoxMainnet>
 *       X_VERIFY_OFFLINE=1 ...  file-only validation, no RPC
 */

const CORE_KEYS = ["FACTORY", "ROUTER", "BONDING"] as const;
const LAUNCH_KEYS = ["DUOLAUNCH_FACTORY", "DUOLAUNCH_ROUTER"] as const;
const SYNC_KEYS = [...CORE_KEYS, ...LAUNCH_KEYS] as const;
const HASH = /^0x[0-9a-fA-F]{40}$/;
const lower = (v: unknown) => String(v ?? "").trim().toLowerCase();

function readJson(file: string): Record<string, string> | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, string>)
      : null;
  } catch {
    return null;
  }
}

function keyDiffs(
  a: Record<string, string>,
  b: Record<string, string>,
  keys: readonly string[],
): string[] {
  const out: string[] = [];
  for (const key of keys) {
    if (lower(a[key]) !== lower(b[key])) {
      out.push(`${key}: ${a[key] || "(empty)"} != ${b[key] || "(empty)"}`);
    }
  }
  return out;
}

async function main() {
  const mode = xModeForNetwork(hre.network.name);
  if (!mode) {
    console.log(
      `[verifyDeploy] skip: ephemeral network "${hre.network.name}" has no ui-v2 mode file`,
    );
    return;
  }
  const offline = process.env.X_VERIFY_OFFLINE === "1";
  const failures: string[] = [];
  const log = (line: string) => console.log(line);

  console.log(`[verifyDeploy] network: ${hre.network.name} -> mode ${mode}`);
  const record = loadDeployedAddresses(hre.network.name);

  for (const key of CORE_KEYS) {
    const value = String(record[key] ?? "").trim();
    if (!HASH.test(value)) {
      failures.push(`deployed record ${key} missing or invalid: ${value || "(empty)"}`);
    }
  }

  const launchConfigured = LAUNCH_KEYS.some((key) =>
    HASH.test(String(record[key] ?? "").trim()),
  );
  if (launchConfigured) {
    for (const key of LAUNCH_KEYS) {
      const value = String(record[key] ?? "").trim();
      if (!HASH.test(value)) {
        failures.push(
          `deployed record ${key} missing or invalid while the launch stack is configured: ${value || "(empty)"}`,
        );
      }
    }
  }

  if (!offline) {
    for (const key of [...CORE_KEYS, ...LAUNCH_KEYS]) {
      const value = String(record[key] ?? "").trim();
      if (!HASH.test(value)) continue;
      const code = await ethers.provider.getCode(value);
      if (!code || code === "0x") {
        failures.push(`no on-chain code at ${key}=${value}`);
      } else {
        log(`[verifyDeploy] on-chain exists OK ${key}=${value}`);
      }
    }

    if (HASH.test(record.FACTORY ?? "") && HASH.test(record.ROUTER ?? "")) {
      const router = new ethers.Contract(record.ROUTER, [
        "function factory() view returns (address)",
      ], ethers.provider);
      try {
        const factory = await router.factory();
        if (lower(factory) !== lower(record.FACTORY)) {
          failures.push(
            `Router.factory() = ${factory}, record FACTORY = ${record.FACTORY}`,
          );
        } else {
          log("[verifyDeploy] Router.factory() OK");
        }
      } catch (e) {
        failures.push(
          `Router.factory() read failed: ${e instanceof Error ? e.message : e}`,
        );
      }
    }

    // New deployments wire DuoLaunch to the restricted sale-pair factory; older
    // deployments used the canonical factory directly.
    const expectedLaunchFactory =
      record.DUOLAUNCH_FACTORY && HASH.test(record.DUOLAUNCH_FACTORY)
        ? record.DUOLAUNCH_FACTORY
        : record.FACTORY;

    if (
      record.DUOLAUNCH_ROUTER &&
      HASH.test(record.DUOLAUNCH_ROUTER) &&
      HASH.test(record.DUOLAUNCH_FACTORY ?? "")
    ) {
      const launchRouter = new ethers.Contract(record.DUOLAUNCH_ROUTER, [
        "function factory() view returns (address)",
      ], ethers.provider);
      try {
        const factory = await launchRouter.factory();
        if (lower(factory) !== lower(record.DUOLAUNCH_FACTORY)) {
          failures.push(
            `DuoLaunchRouter.factory() = ${factory}, record DUOLAUNCH_FACTORY = ${record.DUOLAUNCH_FACTORY}`,
          );
        } else {
          log("[verifyDeploy] DuoLaunchRouter.factory() OK");
        }
      } catch (e) {
        failures.push(
          `DuoLaunchRouter.factory() read failed: ${e instanceof Error ? e.message : e}`,
        );
      }
    }

    if (HASH.test(record.BONDING ?? "")) {
      const launch = new ethers.Contract(record.BONDING, [
        "function uniswapFactory() view returns (address)",
        "function weth() view returns (address)",
      ], ethers.provider);
      try {
        const factory = await launch.uniswapFactory();
        if (lower(factory) !== lower(expectedLaunchFactory)) {
          failures.push(
            `DuoLaunch.uniswapFactory() = ${factory}, expected ${expectedLaunchFactory}`,
          );
        } else {
          log("[verifyDeploy] DuoLaunch.uniswapFactory() OK");
        }
      } catch (e) {
        failures.push(
          `DuoLaunch.uniswapFactory() read failed: ${e instanceof Error ? e.message : e}`,
        );
      }
      if (record.DUOLAUNCH_FACTORY && HASH.test(record.DUOLAUNCH_FACTORY)) {
        const launchFactory = new ethers.Contract(record.DUOLAUNCH_FACTORY, [
          "function duoLaunch() view returns (address)",
          "function canonicalFactory() view returns (address)",
        ], ethers.provider);
        try {
          const wired = await launchFactory.duoLaunch();
          if (lower(wired) !== lower(record.BONDING)) {
            failures.push(
              `DuoLaunchFactory.duoLaunch() = ${wired}, record BONDING = ${record.BONDING}`,
            );
          } else {
            log("[verifyDeploy] DuoLaunchFactory.duoLaunch() OK");
          }
        } catch (e) {
          failures.push(
            `DuoLaunchFactory.duoLaunch() read failed: ${e instanceof Error ? e.message : e}`,
          );
        }
        if (HASH.test(record.FACTORY ?? "")) {
          try {
            const canonical = await launchFactory.canonicalFactory();
            if (lower(canonical) !== lower(record.FACTORY)) {
              failures.push(
                `DuoLaunchFactory.canonicalFactory() = ${canonical}, record FACTORY = ${record.FACTORY}`,
              );
            } else {
              log("[verifyDeploy] DuoLaunchFactory.canonicalFactory() OK");
            }
          } catch (e) {
            failures.push(
              `DuoLaunchFactory.canonicalFactory() read failed: ${e instanceof Error ? e.message : e}`,
            );
          }
        }
      }

      if (record.WGAS && HASH.test(record.WGAS)) {
        try {
          const weth = await launch.weth();
          if (lower(weth) !== lower(record.WGAS)) {
            failures.push(
              `DuoLaunch.weth() = ${weth}, record WGAS = ${record.WGAS}`,
            );
          } else {
            log("[verifyDeploy] DuoLaunch.weth() OK");
          }
        } catch (e) {
          failures.push(
            `DuoLaunch.weth() read failed: ${e instanceof Error ? e.message : e}`,
          );
        }
      }
    }
  }

  // ui-v2 mode file
  const uiDir = findUiDeployedContractsDir();
  const modeFile = X_MODE_FILES[mode];
  const modePath = path.join(uiDir, modeFile);
  const modeJson = readJson(modePath);
  if (!modeJson) {
    failures.push(`ui-v2 mode file is not readable: ${modePath}`);
  } else {
    const diffs = keyDiffs(
      record,
      modeJson,
      launchConfigured ? SYNC_KEYS : CORE_KEYS,
    );
    if (diffs.length > 0) {
      failures.push(
        `ui-v2 ${modeFile} does not match the deployed record:\n  - ${diffs.join("\n  - ")}`,
      );
    } else {
      log(`[verifyDeploy] ui-v2 ${modeFile} exact match OK`);
    }
  }

  // ui-v2 selfnet fallback file
  const selfnet = readJson(path.join(uiDir, X_MODE_FILES.selfnet));
  const legacy = readJson(path.join(uiDir, X_LEGACY_FILE));
  if (!legacy) {
    failures.push(`ui-v2 ${X_LEGACY_FILE} is not readable`);
  } else if (!selfnet) {
    failures.push(
      `ui-v2 ${X_MODE_FILES.selfnet} is not readable, cannot verify ${X_LEGACY_FILE}`,
    );
  } else {
    const diffs = keyDiffs(selfnet, legacy, SYNC_KEYS);
    if (diffs.length > 0) {
      failures.push(
        `ui-v2 ${X_LEGACY_FILE} must equal selfnet record:\n  - ${diffs.join("\n  - ")}`,
      );
    } else {
      log(`[verifyDeploy] ui-v2 ${X_LEGACY_FILE} = selfnet OK`);
    }
  }

  // Cross-mode duplicate check
  const modes = ["selfnet", "testnet", "mainnet"] as const;
  for (const other of modes) {
    if (other === mode) continue;
    const otherJson = readJson(path.join(uiDir, X_MODE_FILES[other]));
    if (!otherJson) continue;
    const hasCore = CORE_KEYS.every(
      (k) => HASH.test(String(otherJson[k] ?? "").trim()),
    );
    if (!hasCore) continue;
    if (keyDiffs(record, otherJson, CORE_KEYS).length === 0 && CORE_KEYS.every((k) => HASH.test(String(record[k] ?? "").trim()))) {
      failures.push(`${mode} and ${other} core trio are identical, possible cross-mode mix-up`);
    }
  }

  if (failures.length > 0) {
    console.error(`\n[verifyDeploy] failed (${failures.length}):`);
    for (const f of failures) console.error(`- ${f}`);
    process.exitCode = 1;
    return;
  }
  console.log(
    "\n[verifyDeploy] all checks passed: deployed record, ui-v2, legacy, and on-chain state are consistent.",
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
