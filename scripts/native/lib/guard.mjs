// Refusal rules. Pure functions over explicit inputs so tests can drive them offline.
import { createHash } from "node:crypto";
import { AI_KEYRING_SERVICE, APP_STATE_PATHS, BUNDLE_ID, KEYRING_SERVICE, REPO, TEST_ACCOUNT_PREFIX } from "./items.mjs";

export const CI_VARS = [
  "CI", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE", "CIRCLECI", "TRAVIS", "TF_BUILD",
  "JENKINS_URL", "TEAMCITY_VERSION", "BITBUCKET_BUILD_NUMBER", "RUNNER_ENVIRONMENT", "CODEBUILD_BUILD_ID",
];

export const REQUIRED_ACKS = ["synthetic-data-only", "loopback-only", "no-user-credentials", "isolated-environment", "single-item-run"];
export const ITEM_ACKS = { N4W: ["synthetic-write-target"] };
export const MAX_GRANT_MS = 24 * 60 * 60 * 1000;
export const GRANT_ENV = "DBDOCK_NATIVE_AUTHORIZATION";
export const AUTH_FIELDS = ["item", "grantedBy", "approvedVia", "notBefore", "expiresAt", "token", "repo", "commit", "scope", "acknowledgements"];

export const digest = (text) => createHash("sha256").update(String(text)).digest("hex");
export const confirmPhrase = (itemId, token) => `RUN ${itemId} ${String(token).slice(-6)}`;

export function scopeFields(item) {
  const fields = ["group"];
  if (item.group === "mac-idle") fields.push("testAccount", "app", "testKeychain");
  if (item.id === "N2") fields.push("clipboard");
  if (item.id === "N5") fields.push("voiceOverCapture");
  return fields;
}

export const requiredAcks = (item) => [...REQUIRED_ACKS, ...(ITEM_ACKS[item.id] ?? [])];

/** Conditions under which nothing may start, regardless of any grant. */
export function ambientRefusals({ env, isTTY, platform }) {
  const problems = [];
  for (const name of CI_VARS) if (env[name] !== undefined && env[name] !== "") problems.push(`${name} is set; native items never run under CI`);
  if (env.npm_lifecycle_event || env.npm_lifecycle_script) problems.push("started from a package script; run node scripts/native/cli.mjs directly");
  if (!isTTY) problems.push("stdin/stdout is not an interactive terminal");
  if (platform !== "darwin") problems.push(`platform ${platform} is not macOS`);
  return problems;
}

/** Validates an owner grant for exactly one item, one commit and one run. Unknown fields are refused. */
export function checkAuthorization(record, { item, now, envGrant, head }) {
  const problems = [];
  const r = record && typeof record === "object" && !Array.isArray(record) ? record : {};
  for (const key of Object.keys(r)) if (!AUTH_FIELDS.includes(key)) problems.push(`unknown authorization field ${key}`);
  if (r.item !== item.id) problems.push(`authorization is for ${r.item ?? "no item"}, not ${item.id}`);
  if (r.grantedBy !== "owner") problems.push('grantedBy must be "owner"');
  if (typeof r.approvedVia !== "string" || !/^[\w .-]{1,64}$/.test(r.approvedVia)) problems.push("approvedVia must name the approval channel");
  if (typeof r.token !== "string" || !/^[0-9a-f]{32,128}$/.test(r.token)) problems.push("token must be 32+ lowercase hex characters");
  if (r.repo !== REPO) problems.push(`repo must be ${REPO}`);
  if (typeof r.commit !== "string" || !/^[0-9a-f]{40}$/.test(r.commit)) problems.push("commit must be the full 40-character SHA under test");
  else if (head !== undefined && r.commit !== head) problems.push("the checkout is not at the authorized commit");
  const from = Date.parse(r.notBefore);
  const until = Date.parse(r.expiresAt);
  if (!Number.isFinite(from) || !Number.isFinite(until)) problems.push("notBefore and expiresAt must be ISO timestamps");
  else {
    if (until <= from) problems.push("expiresAt must follow notBefore");
    if (until - from > MAX_GRANT_MS) problems.push("the grant window may not exceed 24 hours");
    if (now < from) problems.push("the grant is not yet valid");
    if (now >= until) problems.push("the grant has expired");
  }
  const acks = Array.isArray(r.acknowledgements) ? r.acknowledgements : [];
  for (const ack of requiredAcks(item)) if (!acks.includes(ack)) problems.push(`missing acknowledgement ${ack}`);
  for (const ack of acks) if (!requiredAcks(item).includes(ack)) problems.push(`unknown acknowledgement ${ack}`);
  const scope = r.scope && typeof r.scope === "object" && !Array.isArray(r.scope) ? r.scope : {};
  const allowed = scopeFields(item);
  for (const key of Object.keys(scope)) if (!allowed.includes(key)) problems.push(`scope.${key} is not allowed for ${item.id}`);
  if (scope.group !== item.group) problems.push(`scope.group must be ${item.group}`);
  if (item.group === "mac-idle") {
    if (typeof scope.testAccount !== "string" || !/^dbdock-native[a-z0-9-]*$/.test(scope.testAccount))
      problems.push(`scope.testAccount must name an account starting with ${TEST_ACCOUNT_PREFIX}`);
    if (typeof scope.app !== "string" || !scope.app.startsWith(`/Users/${scope.testAccount}/`) || !scope.app.endsWith(".app"))
      problems.push("scope.app must be a DBDock.app inside the test account home");
    if (!isTestKeychainPath(scope.testKeychain, scope.testAccount)) problems.push("scope.testKeychain must be ~<testAccount>/Library/Keychains/dbdock-native-*.keychain-db");
  }
  if (item.id === "N2" && scope.clipboard !== true) problems.push("N2 needs scope.clipboard=true (system clipboard is authorized separately)");
  if (item.id === "N5" && "voiceOverCapture" in scope && typeof scope.voiceOverCapture !== "boolean") problems.push("scope.voiceOverCapture must be true or false");
  const token = typeof r.token === "string" ? r.token : "";
  if (envGrant !== `${item.id}:${token}`) problems.push(`${GRANT_ENV} must equal "${item.id}:<token>" for this run`);
  return { ok: problems.length === 0, problems, tokenDigest: digest(token) };
}

/** Only whitelisted fields, never the token, go into reports. */
export function authorizationRecord(record, item) {
  const scope = {};
  for (const key of scopeFields(item)) if (record.scope && key in record.scope) scope[key] = record.scope[key];
  return {
    item: record.item, grantedBy: record.grantedBy, approvedVia: record.approvedVia, notBefore: record.notBefore,
    expiresAt: record.expiresAt, repo: record.repo, commit: record.commit, scope, acknowledgements: [...record.acknowledgements],
  };
}

export function isTestKeychainPath(path, account) {
  if (typeof path !== "string" || typeof account !== "string") return false;
  const prefix = `/Users/${account}/Library/Keychains/`;
  return path.startsWith(prefix) && /^dbdock-native-[a-z0-9-]+\.keychain-db$/.test(path.slice(prefix.length));
}

/**
 * Identity comes first and uses only non-sensitive facts (passwd entry, HOME,
 * console owner). Nothing in the account is probed until this list is empty.
 */
export function identityRefusals(id, scope) {
  const problems = [];
  const account = scope.testAccount;
  if (!String(id.username).startsWith(TEST_ACCOUNT_PREFIX)) problems.push("desktop items only run in a dbdock-native* account");
  if (id.username !== account) problems.push(`current user is not the declared test account ${account}`);
  if (id.passwdHome !== `/Users/${account}`) problems.push("the account home is not /Users/<testAccount>");
  if (id.envHome !== id.passwdHome) problems.push("HOME does not match the account home");
  if (id.consoleUser !== id.username) problems.push("the graphical console session belongs to another user");
  return problems;
}

/** Desktop isolation, checked after identity and after the account lock is held. */
export function desktopRefusals(probe, scope) {
  const problems = [];
  const account = scope.testAccount;
  if (!probe.lockAcquired) problems.push("another native run holds this account (~/.dbdock-native-lock)");
  if (probe.accountMarker !== account) problems.push("the test account marker file is missing or names another account");
  if (probe.defaultKeychain !== scope.testKeychain) problems.push("the default keychain is not the declared test keychain");
  if (!Array.isArray(probe.searchList) || probe.searchList.length !== 1 || probe.searchList[0] !== scope.testKeychain)
    problems.push("the keychain search list must contain only the declared test keychain");
  if (probe.keychainItemCount !== 0) problems.push("the test keychain is not fresh (it holds items or could not be listed)");
  for (const service of [KEYRING_SERVICE, AI_KEYRING_SERVICE]) {
    const state = probe.services?.[service];
    if (state !== "absent") problems.push(`${service} lookup in the search domain was ${state ?? "not run"}, not a clear "not found"`);
  }
  if (probe.appBundleId !== BUNDLE_ID) problems.push(`the app under test is not ${BUNDLE_ID}`);
  if (!probe.appLocalMarker) problems.push("the app under test lacks DBDockLocalSigningIdentity; in-app updates could contact the network");
  if (!probe.appExecutable) problems.push("the app executable could not be resolved");
  if (probe.appRunning !== "none") problems.push(`DBDock instance check was ${probe.appRunning}; ownership cannot be verified`);
  if (probe.voiceOver !== "none") problems.push(`VoiceOver check was ${probe.voiceOver}; it must be off before the run`);
  for (const rel of APP_STATE_PATHS) if (probe.existingState?.includes(rel)) problems.push(`app state already exists: ~/${rel}`);
  for (const error of probe.stateErrors ?? []) problems.push(`app state could not be checked: ${error}`);
  return problems;
}

/** Checked before any docker command: no remote override may be in effect. */
export function dockerEnvRefusals(env, cli) {
  const problems = [];
  if (env.DOCKER_HOST) problems.push("DOCKER_HOST is set; unset it so the local context is used");
  if (env.DOCKER_CONTEXT) problems.push("DOCKER_CONTEXT is set; unset it so the local default context is used");
  if (!cli) problems.push("docker CLI not found on PATH");
  return problems;
}

/** The resolved endpoint must be a local unix socket; every later call pins it. */
export function dockerEndpointRefusals(endpoint, socket) {
  const problems = [];
  if (typeof endpoint !== "string" || !/^unix:\/\/\/\S+$/.test(endpoint)) problems.push("the Docker context is not a local unix socket");
  else if (!socket?.socket) problems.push("the Docker socket path is not a local socket");
  return problems;
}

export function dockerRefusals(probe, images) {
  const problems = [];
  for (const image of images) {
    if (probe.images?.[image] !== "present") problems.push(`image ${image} is ${probe.images?.[image] ?? "unchecked"} (runs never pull)`);
  }
  if (probe.leftovers === null) problems.push("could not list containers from earlier native runs");
  else if (probe.leftovers?.length) problems.push(`containers from an earlier native run still exist: ${probe.leftovers.join(", ")}`);
  return problems;
}
