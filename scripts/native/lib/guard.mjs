// Refusal rules. Pure functions over explicit inputs so tests can drive them offline.
import { createHash } from "node:crypto";
import { AI_KEYRING_SERVICE, APP_STATE_PATHS, BUNDLE_ID, KEYRING_SERVICE, LEGACY_STATE_PATHS, REPO, TEST_ACCOUNT_PREFIX } from "./items.mjs";

export const CI_VARS = [
  "CI", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE", "CIRCLECI", "TRAVIS", "TF_BUILD",
  "JENKINS_URL", "TEAMCITY_VERSION", "BITBUCKET_BUILD_NUMBER", "RUNNER_ENVIRONMENT", "CODEBUILD_BUILD_ID",
];

export const REQUIRED_ACKS = ["synthetic-data-only", "loopback-only", "no-user-credentials", "isolated-environment", "single-item-run"];
export const ITEM_ACKS = { N4W: ["synthetic-write-target"] };
export const MAX_GRANT_MS = 24 * 60 * 60 * 1000;
export const GRANT_ENV = "DBDOCK_NATIVE_AUTHORIZATION";
export const AUTH_FIELDS = ["item", "grantedBy", "approvedVia", "notBefore", "expiresAt", "token", "repo", "commit", "scope", "acknowledgements"];
// approvedVia is a channel name or the digest of a reference, never free text such as an account or a ticket body.
export const APPROVAL_CHANNELS = ["PM", "chat", "issue", "email", "meeting", "in-person"];
const APPROVAL_DIGEST = /^sha256:[0-9a-f]{64}$/;

export const digest = (text) => createHash("sha256").update(String(text)).digest("hex");
export const confirmPhrase = (itemId, token) => `RUN ${itemId} ${String(token).slice(-6)}`;

export function scopeFields(item) {
  const fields = ["group"];
  if (item.group === "mac-idle") fields.push("testAccount", "app", "appSha256", "testKeychain");
  if (item.id === "N2") fields.push("clipboard");
  if (item.id === "N5") fields.push("voiceOverCapture");
  return fields;
}

export const requiredAcks = (item) => [...REQUIRED_ACKS, ...(ITEM_ACKS[item.id] ?? [])];

/** Conditions under which nothing may start, regardless of any grant. */
export function runtimeRefusals({ env, platform }) {
  const problems = [];
  for (const name of CI_VARS) if (env[name] !== undefined && env[name] !== "") problems.push(`${name} is set; native items never run under CI`);
  if (env.npm_lifecycle_event || env.npm_lifecycle_script) problems.push("started from a package script; run node scripts/native/cli.mjs directly");
  if (platform !== "darwin") problems.push(`platform ${platform} is not macOS`);
  return problems;
}

export function ambientRefusals(runtime) {
  const problems = runtimeRefusals(runtime);
  if (!runtime.isTTY) problems.push("stdin/stdout is not an interactive terminal");
  return problems;
}

/** Validates an owner grant for exactly one item, one commit and one run. Unknown fields are refused. */
export function checkAuthorization(record, { item, now, envGrant, head }) {
  const problems = [];
  const r = record && typeof record === "object" && !Array.isArray(record) ? record : {};
  for (const key of Object.keys(r)) if (!AUTH_FIELDS.includes(key)) problems.push(`unknown authorization field ${key}`);
  if (r.item !== item.id) problems.push(`authorization is for ${r.item ?? "no item"}, not ${item.id}`);
  if (r.grantedBy !== "owner") problems.push('grantedBy must be "owner"');
  if (!APPROVAL_CHANNELS.includes(r.approvedVia) && !(typeof r.approvedVia === "string" && APPROVAL_DIGEST.test(r.approvedVia))) {
    problems.push(`approvedVia must be one of ${APPROVAL_CHANNELS.join(", ")} or sha256:<64 hex> of a reference`);
  }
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
    if (!isTestAppPath(scope.app, scope.testAccount)) problems.push("scope.app must be /Users/<testAccount>/Applications/<name>.app");
    if (typeof scope.appSha256 !== "string" || !/^[0-9a-f]{64}$/.test(scope.appSha256))
      problems.push("scope.appSha256 must be the approved build's executable SHA-256 (64 lowercase hex)");
    if (!isTestKeychainPath(scope.testKeychain, scope.testAccount)) problems.push("scope.testKeychain must be ~<testAccount>/Library/Keychains/dbdock-native-*.keychain-db");
  }
  if (item.id === "N2" && scope.clipboard !== true) problems.push("N2 needs scope.clipboard=true (system clipboard is authorized separately)");
  if (item.id === "N5" && "voiceOverCapture" in scope && typeof scope.voiceOverCapture !== "boolean") problems.push("scope.voiceOverCapture must be true or false");
  const token = typeof r.token === "string" ? r.token : "";
  if (envGrant !== `${item.id}:${token}`) problems.push(`${GRANT_ENV} must equal "${item.id}:<token>" for this run`);
  return { ok: problems.length === 0, problems, tokenDigest: digest(token) };
}

const SCOPE_ALIASES = { testAccount: "<test-account>", app: "<test-app>", testKeychain: "<test-keychain>" };

const isoOrNull = (value) => (Number.isFinite(Date.parse(value)) ? new Date(Date.parse(value)).toISOString() : null);

/**
 * Only whitelisted fields, never the token, go into reports, and each one is reduced to
 * an enum, a fixed format or a short digest: no field can carry free text into a report.
 */
export function authorizationRecord(record, item) {
  const scope = {};
  for (const key of scopeFields(item)) {
    if (!record.scope || !(key in record.scope)) continue;
    const value = record.scope[key];
    if (key in SCOPE_ALIASES) scope[key] = `${SCOPE_ALIASES[key]} sha256:${digest(value).slice(0, 12)}`;
    else if (key === "appSha256") scope[key] = /^[0-9a-f]{64}$/.test(value) ? value : "invalid";
    else if (key === "group") scope[key] = value === item.group ? value : "invalid";
    else scope[key] = value === true;
  }
  const via = record.approvedVia;
  return {
    item: item.id,
    grantedBy: record.grantedBy === "owner" ? "owner" : "invalid",
    approvedVia: APPROVAL_CHANNELS.includes(via) ? via : typeof via === "string" && APPROVAL_DIGEST.test(via) ? `sha256:${via.slice(7, 19)}` : "invalid",
    notBefore: isoOrNull(record.notBefore),
    expiresAt: isoOrNull(record.expiresAt),
    repo: record.repo === REPO ? REPO : "invalid",
    commit: /^[0-9a-f]{40}$/.test(record.commit) ? record.commit : "invalid",
    scope,
    acknowledgements: (Array.isArray(record.acknowledgements) ? record.acknowledgements : []).filter((a) => requiredAcks(item).includes(a)),
  };
}

export function isTestKeychainPath(path, account) {
  if (typeof path !== "string" || typeof account !== "string") return false;
  const prefix = `/Users/${account}/Library/Keychains/`;
  return path.startsWith(prefix) && /^dbdock-native-[a-z0-9-]+\.keychain-db$/.test(path.slice(prefix.length));
}

/** Exactly one level below ~/Applications; symbolic links on the way are refused later by realpath. */
export function isTestAppPath(path, account) {
  if (typeof path !== "string" || typeof account !== "string") return false;
  const prefix = `/Users/${account}/Applications/`;
  return path.startsWith(prefix) && /^[A-Za-z0-9][A-Za-z0-9 _.-]*\.app$/.test(path.slice(prefix.length)) && !path.includes("/../");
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

/*
 * Desktop isolation runs in stages after identity and the account lock. Each stage
 * must be clean before the next one issues any call: no keychain command runs until
 * the account marker and canonical paths hold, and nothing reads keychain contents
 * until the default keychain and search list are exactly the declared test keychain.
 */

/** Stage 1: files only. */
export function accountRefusals(probe, scope) {
  const problems = [];
  const account = scope.testAccount;
  if (probe.accountMarker !== account) problems.push("the test account marker file is missing or names another account");
  if (probe.realHome !== `/Users/${account}`) problems.push("the account home resolves through a symbolic link");
  if (probe.realKeychain !== scope.testKeychain) problems.push("scope.testKeychain is missing or resolves through a symbolic link");
  if (probe.realApp !== scope.app) problems.push("scope.app is missing or resolves through a symbolic link");
  return problems;
}

/** Stage 2: configuration only, each call's exit status checked. */
export function keychainListRefusals(probe, scope) {
  const problems = [];
  if (probe.defaultKeychainCode !== 0 || probe.defaultKeychain !== scope.testKeychain) problems.push("the default keychain is not the declared test keychain (or could not be read)");
  if (probe.searchListCode !== 0 || !Array.isArray(probe.searchList) || probe.searchList.length !== 1 || probe.searchList[0] !== scope.testKeychain)
    problems.push("the keychain search list must contain only the declared test keychain (or could not be read)");
  return problems;
}

/** Stage 3: queries addressed explicitly to the declared test keychain file. */
export function keychainContentRefusals(probe) {
  const problems = [];
  if (probe.keychainItemCount !== 0) problems.push("the test keychain is not fresh (it holds items or could not be listed)");
  for (const service of [KEYRING_SERVICE, AI_KEYRING_SERVICE]) {
    const state = probe.services?.[service];
    if (state !== "absent") problems.push(`${service} lookup in the test keychain was ${state ?? "not run"}, not a clear "not found"`);
  }
  return problems;
}

/** Stage 4: the approved build, running processes and app state. */
export function appRefusals(probe, scope) {
  const problems = [];
  if (probe.appBundleId !== BUNDLE_ID) problems.push(`the app under test is not ${BUNDLE_ID}`);
  if (!probe.appLocalMarker) problems.push("the app under test lacks DBDockLocalSigningIdentity; in-app updates could contact the network");
  if (!probe.appExecutable) problems.push("the app executable could not be resolved");
  else if (probe.appHash !== scope.appSha256) problems.push("the app executable does not match scope.appSha256 (not the approved build)");
  if (probe.appRunning !== "none") problems.push(`DBDock instance check was ${probe.appRunning}; ownership cannot be verified`);
  if (probe.voiceOver !== "none") problems.push(`VoiceOver check was ${probe.voiceOver}; it must be off before the run`);
  for (const rel of APP_STATE_PATHS) if (probe.existingState?.includes(rel)) problems.push(`app state already exists: ~/${rel}`);
  for (const rel of LEGACY_STATE_PATHS) if (probe.existingState?.includes(rel)) problems.push(`legacy app data exists and would be migrated: ~/${rel}`);
  for (const error of probe.stateErrors ?? []) problems.push(`app state could not be checked: ${error}`);
  return problems;
}

/** All stages at once, for reports and tests. */
export function desktopRefusals(probe, scope) {
  return [
    ...(probe.lockAcquired ? [] : ["another native run holds this account (~/.dbdock-native-lock)"]),
    ...accountRefusals(probe, scope), ...keychainListRefusals(probe, scope), ...keychainContentRefusals(probe), ...appRefusals(probe, scope),
  ];
}

// The docker CLI is taken from the first of these that exists, never from PATH.
export const DOCKER_CLI_PATHS = [
  "/usr/local/bin/docker",
  "/opt/homebrew/bin/docker",
  "/Applications/Docker.app/Contents/Resources/bin/docker",
  "/Applications/OrbStack.app/Contents/MacOS/xbin/docker",
];
export const DOCKER_SOCKET = "/var/run/docker.sock";

/** Where the default socket may resolve: itself, or the Docker Desktop, OrbStack or Colima default socket in the account home. */
export const dockerSocketTargets = (home) => [
  DOCKER_SOCKET, `/private${DOCKER_SOCKET}`, `${home}/.docker/run/docker.sock`, `${home}/.orbstack/run/docker.sock`, `${home}/.colima/default/docker.sock`,
];

const ownedBy = (stat, uid) => stat?.uid === 0 || stat?.uid === uid;

/** Checked before any docker command: no remote override may be in effect. */
export function dockerEnvRefusals(env) {
  const problems = [];
  if (env.DOCKER_HOST) problems.push("DOCKER_HOST is set; unset it so the local default socket is used");
  if (env.DOCKER_CONTEXT) problems.push("DOCKER_CONTEXT is set; unset it so the local default socket is used");
  return problems;
}

/** `cli` is { path, real, stat, executable } for the first trusted location that exists, or null. */
export function dockerCliRefusals(cli, uid) {
  if (!cli) return [`no docker CLI at a trusted location (${DOCKER_CLI_PATHS.join(", ")}); PATH is not searched`];
  const problems = [];
  if (!cli.real || !cli.stat?.file || cli.stat.symlink) problems.push(`${cli.path} does not resolve to a regular file`);
  else {
    if (!ownedBy(cli.stat, uid)) problems.push(`the docker CLI behind ${cli.path} belongs to another account`);
    if (cli.stat.mode & 0o022) problems.push(`the docker CLI behind ${cli.path} is writable by group or others`);
    if (!cli.executable) problems.push(`the docker CLI behind ${cli.path} is not executable`);
  }
  return problems;
}

/**
 * `link` is lstat of DOCKER_SOCKET, `real` its canonical path and `target` lstat of that.
 * Nothing else is looked up: no Docker context and no file under ~/.docker is read.
 */
export function dockerSocketRefusals({ link, real, target }, { home, uid }) {
  if (!link) return [`${DOCKER_SOCKET} does not exist; enable the default Docker socket (Docker contexts are not read)`];
  if (link.symlink ? !ownedBy(link, uid) : !link.socket) return [`${DOCKER_SOCKET} is neither a socket nor a link owned by root or this account`];
  if (!real || !dockerSocketTargets(home).includes(real)) return [`${DOCKER_SOCKET} resolves outside the allowed local daemon sockets`];
  if (!target?.socket || target.symlink) return [`${DOCKER_SOCKET} does not resolve to a unix socket`];
  if (!ownedBy(target, uid)) return ["the Docker socket belongs to another account"];
  return [];
}

export function dockerRefusals(probe, images) {
  const problems = [];
  for (const image of images) {
    const state = probe.images?.[image];
    if (state === "missing") problems.push(`image ${image} is not present locally; runs use --pull=never and never pull or build, so the owner pre-provisions it`);
    else if (state !== "present") problems.push(`image ${image} could not be inspected (${state ?? "unchecked"}); nothing is pulled`);
  }
  if (probe.leftovers === null) problems.push("could not list containers from earlier native runs");
  else if (probe.leftovers?.length) problems.push(`containers from an earlier native run still exist: ${probe.leftovers.join(", ")}`);
  return problems;
}
