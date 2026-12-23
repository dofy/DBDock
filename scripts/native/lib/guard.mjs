// Refusal rules. Pure functions over explicit inputs so tests can drive them offline.
import { createHash } from "node:crypto";
import { APP_STATE_PATHS, BUNDLE_ID, TEST_ACCOUNT_PREFIX } from "./items.mjs";

export const CI_VARS = [
  "CI", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE", "CIRCLECI", "TRAVIS", "TF_BUILD",
  "JENKINS_URL", "TEAMCITY_VERSION", "BITBUCKET_BUILD_NUMBER", "RUNNER_ENVIRONMENT", "CODEBUILD_BUILD_ID",
];

export const REQUIRED_ACKS = ["synthetic-data-only", "loopback-only", "no-user-credentials", "isolated-environment", "single-item-run"];
export const MAX_GRANT_MS = 24 * 60 * 60 * 1000;
export const GRANT_ENV = "DBDOCK_NATIVE_AUTHORIZATION";

export const digest = (text) => createHash("sha256").update(String(text)).digest("hex");
export const confirmPhrase = (itemId, token) => `RUN ${itemId} ${String(token).slice(-6)}`;

/** Conditions under which nothing may start, regardless of any grant. */
export function ambientRefusals({ env, isTTY, platform }) {
  const problems = [];
  for (const name of CI_VARS) if (env[name] !== undefined && env[name] !== "") problems.push(`${name} is set; native items never run under CI`);
  if (env.npm_lifecycle_event || env.npm_lifecycle_script) problems.push("started from a package script; run node scripts/native/cli.mjs directly");
  if (!isTTY) problems.push("stdin/stdout is not an interactive terminal");
  if (platform !== "darwin") problems.push(`platform ${platform} is not macOS`);
  return problems;
}

/** Validates an owner grant for exactly one item and one run. */
export function checkAuthorization(record, { item, now, envGrant, consumed = [] }) {
  const problems = [];
  const r = record && typeof record === "object" ? record : {};
  if (r.item !== item.id) problems.push(`authorization is for ${r.item ?? "no item"}, not ${item.id}`);
  if (r.grantedBy !== "owner") problems.push('grantedBy must be "owner"');
  if (typeof r.token !== "string" || !/^[0-9a-f]{32,128}$/.test(r.token)) problems.push("token must be 32+ lowercase hex characters");
  const from = Date.parse(r.notBefore);
  const until = Date.parse(r.expiresAt);
  if (!Number.isFinite(from) || !Number.isFinite(until)) problems.push("notBefore and expiresAt must be ISO timestamps");
  else {
    if (until <= from) problems.push("expiresAt must follow notBefore");
    if (until - from > MAX_GRANT_MS) problems.push("the grant window may not exceed 24 hours");
    if (now < from) problems.push("the grant is not yet valid");
    if (now > until) problems.push("the grant has expired");
  }
  const acks = Array.isArray(r.acknowledgements) ? r.acknowledgements : [];
  for (const ack of REQUIRED_ACKS) if (!acks.includes(ack)) problems.push(`missing acknowledgement ${ack}`);
  const scope = r.scope && typeof r.scope === "object" ? r.scope : {};
  if (scope.group !== item.group) problems.push(`scope.group must be ${item.group}`);
  if (item.group === "mac-idle") {
    if (typeof scope.testAccount !== "string" || !scope.testAccount.startsWith(TEST_ACCOUNT_PREFIX))
      problems.push(`scope.testAccount must name an account starting with ${TEST_ACCOUNT_PREFIX}`);
    if (typeof scope.app !== "string" || !scope.app.endsWith(".app")) problems.push("scope.app must be the path of the DBDock.app under test");
    if (!isTestKeychainPath(scope.testKeychain, scope.testAccount)) problems.push("scope.testKeychain must be ~<testAccount>/Library/Keychains/dbdock-native-*.keychain-db");
  }
  if (item.id === "N2" && scope.clipboard !== true) problems.push("N2 needs scope.clipboard=true (system clipboard is authorized separately)");
  const token = typeof r.token === "string" ? r.token : "";
  if (envGrant !== `${item.id}:${token}`) problems.push(`${GRANT_ENV} must equal "${item.id}:<token>" for this run`);
  const tokenDigest = digest(token);
  if (consumed.includes(tokenDigest)) problems.push("this authorization token was already used; ask the owner for a new grant");
  return { ok: problems.length === 0, problems, tokenDigest };
}

export function isTestKeychainPath(path, account) {
  if (typeof path !== "string" || typeof account !== "string") return false;
  const prefix = `/Users/${account}/Library/Keychains/`;
  return path.startsWith(prefix) && /^dbdock-native-[a-z0-9-]+\.keychain-db$/.test(path.slice(prefix.length));
}

/**
 * Desktop isolation: a dedicated account whose keychains and app state are dedicated to tests.
 * `probe` holds facts gathered by the runner; nothing here touches the system.
 */
export function desktopRefusals(probe, scope) {
  const problems = [];
  const account = scope.testAccount;
  if (probe.username !== account) problems.push(`current user is not the declared test account ${account}`);
  if (!String(probe.username).startsWith(TEST_ACCOUNT_PREFIX)) problems.push("desktop items only run in a dbdock-native* account");
  if (probe.home !== `/Users/${account}`) problems.push("HOME is not the test account home");
  if (probe.accountMarker !== account) problems.push("the test account marker file is missing or names another account");
  if (probe.defaultKeychain !== scope.testKeychain) problems.push("the default keychain is not the declared test keychain");
  if (!probe.searchList || probe.searchList.length !== 1 || probe.searchList[0] !== scope.testKeychain)
    problems.push("the keychain search list must contain only the declared test keychain");
  if (probe.appBundleId !== BUNDLE_ID) problems.push(`the app under test is not ${BUNDLE_ID}`);
  if (!probe.appLocalMarker) problems.push("the app under test lacks DBDockLocalSigningIdentity; in-app updates could contact the network");
  if (!probe.appExecutable) problems.push("the app executable could not be resolved");
  if (probe.runningAppPids?.length) problems.push("DBDock is already running in this account; ownership cannot be verified");
  for (const rel of APP_STATE_PATHS) if (probe.existingState?.includes(rel)) problems.push(`app state already exists: ~/${rel}`);
  if (probe.existingKeychainItem) problems.push("the test keychain already holds a DBDock item; ownership cannot be verified");
  return problems;
}

export function dockerRefusals(probe, images) {
  const problems = [];
  if (probe.dockerHostEnv && !probe.dockerHostEnv.startsWith("unix://")) problems.push("DOCKER_HOST points to a non-local daemon");
  if (!probe.contextEndpoint || !probe.contextEndpoint.startsWith("unix://")) problems.push("the Docker context is not a local unix socket");
  for (const image of images) if (!probe.images?.[image]) problems.push(`image ${image} is not present locally (runs never pull)`);
  if (probe.leftovers?.length) problems.push(`containers from an earlier native run still exist: ${probe.leftovers.join(", ")}`);
  return problems;
}
