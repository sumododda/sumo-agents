import { createHash } from 'node:crypto';
import { endpointCredentialNameProblem, registerCredentialNames } from './auth.mjs';
import { getMeta, setMeta, tx } from './db.mjs';
import { UsageError } from './memory.mjs';

const ENDPOINTS_KEY = 'models.endpoints';
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const OPENAI_PREFIX = 'openai/';

/** The endpoint is part of Sumo's model name: two endpoints may serve the same id at different prices. */
export const endpointModelName = (slug, id) => `${OPENAI_PREFIX}${slug}/${id}`;

/** A stable identity for binding saved work to an address and a credential reference without storing either in the work. */
export const endpointIdentity = (spec) => createHash('sha256').update(JSON.stringify([spec.baseUrl, spec.keyEnv])).digest('hex');

/** Only references to environment variables are kept, never the credentials themselves. */
export function listEndpoints(db) {
  const endpoints = JSON.parse(getMeta(db, ENDPOINTS_KEY) ?? '[]');
  if (!Array.isArray(endpoints)) throw new UsageError('the endpoint registry is not a list');
  registerCredentialNames(endpoints.map((endpoint) => endpoint.keyEnv).filter(Boolean));
  return endpoints;
}

export function endpointCredentialNames(db) {
  return [...new Set(listEndpoints(db).map((endpoint) => endpoint.keyEnv).filter(Boolean))];
}

/** Only used for validation. The key itself never leaves this module's validation call. */
const credential = (endpoint) => (endpoint.keyEnv ? process.env[endpoint.keyEnv]?.trim() || null : null);

function endpointAddress(endpoint) {
  const slug = String(endpoint.slug ?? '').trim();
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(slug)) throw new UsageError('endpoint name must be 1–64 lowercase letters, numbers, hyphens or underscores, starting with a letter or number');
  let url;
  try {
    url = new URL(String(endpoint.baseUrl ?? '').trim());
  } catch {
    throw new UsageError('endpoint base URL must be an HTTP or HTTPS URL');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.includes('?') || url.href.includes('#')) {
    throw new UsageError('endpoint base URL must be HTTP or HTTPS, without credentials, query or fragment');
  }
  const baseUrl = url.href.replace(/\/+$/, '');
  const keyEnv = String(endpoint.keyEnv ?? '').trim() || null;
  const keyProblem = keyEnv ? endpointCredentialNameProblem(keyEnv) : null;
  if (keyProblem) throw new UsageError(keyProblem);
  const key = credential({ keyEnv });
  let decodedPath = url.pathname;
  try { decodedPath = decodeURIComponent(decodedPath); } catch { /* The address is still checked as written. */ }
  if (key && (baseUrl.includes(key) || decodedPath.includes(key))) throw new UsageError('endpoint base URL contains its credential — keep the key in the environment variable');
  return { slug, baseUrl, keyEnv };
}

function priceOf(price) {
  if (price === null || price === undefined) return null;
  const { input, output, cacheRead = 1 } = price;
  if ([input, output, cacheRead].some((value) => !Number.isFinite(value) || value < 0)) throw new UsageError('model prices and the cache read multiplier must be non-negative numbers');
  return { input, output, cacheRead };
}

function capabilitiesOf(capabilities = {}) {
  const known = Object.fromEntries(['tools', 'schema', 'stream', 'usage', 'vision', 'streamUsage'].map((name) => [name, capabilities[name] === true]));
  known.streamReportsUsage = typeof capabilities.streamReportsUsage === 'boolean' ? capabilities.streamReportsUsage : known.streamUsage;
  known.efforts = Array.isArray(capabilities.efforts) ? EFFORTS.filter((effort) => capabilities.efforts.includes(effort)) : [];
  if (['max_tokens', 'max_completion_tokens'].includes(capabilities.tokenLimit)) known.tokenLimit = capabilities.tokenLimit;
  if (Number.isSafeInteger(capabilities.maxOutputTokens) && capabilities.maxOutputTokens > 0) known.maxOutputTokens = capabilities.maxOutputTokens;
  return known;
}

/** Provider labels and errors may be displayed in a terminal; keep only printable words. */
const display = (value, limit = 300) => String(value ?? '').replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, limit);

function validModelId(value, key = null) {
  const id = String(value ?? '').trim();
  if (!id || id.length > 1024 || /[\p{Cc}\p{Cf}]/u.test(id)) throw new UsageError('model id must be non-empty text without control characters');
  if (key && id.includes(key)) throw new UsageError('model id contains the endpoint credential');
  return id;
}

/** Validate a discovered or manually entered model before making a request or recording its usage. */
export function checkedEndpointModelId(endpoint, value) {
  return validModelId(value, credential(endpoint));
}

function modelEntry(model, before = null, key = null) {
  const id = validModelId(model.id, key);
  const merged = { ...before, ...model };
  const price = priceOf(merged.price);
  const label = key && String(merged.label ?? '').includes(key) ? id : display(merged.label) || id;
  const note = key && String(merged.note ?? '').includes(key) ? '' : display(merged.note);
  return {
    id,
    label,
    capabilities: capabilitiesOf(merged.capabilities ?? {}),
    ok: merged.ok !== false,
    ...(note ? { note } : {}),
    ...(merged.manual ? { manual: true } : {}),
    ...(price ? { price } : {}),
  };
}

function modelEntries(models, previous = [], key = null) {
  if (!Array.isArray(models)) throw new UsageError('endpoint models must be a list');
  const entries = models.map((model) => modelEntry(model, previous.find((old) => old.id === String(model.id ?? '').trim()), key));
  if (new Set(entries.map((entry) => entry.id)).size !== entries.length) throw new UsageError('duplicate endpoint model id');
  return entries;
}

/** All registry changes read the current state in a transaction, so settings in another chat cannot be lost. */
function changeEndpoints(db, change) {
  return tx(db, () => {
    const endpoints = listEndpoints(db);
    const result = change(endpoints);
    registerCredentialNames(endpoints.map((endpoint) => endpoint.keyEnv).filter(Boolean));
    setMeta(db, ENDPOINTS_KEY, JSON.stringify(endpoints));
    return result;
  });
}

export function saveEndpoint(db, endpoint, { expected } = {}) {
  const address = endpointAddress(endpoint);
  return changeEndpoints(db, (endpoints) => {
    const index = endpoints.findIndex((old) => old.slug === address.slug);
    const before = endpoints[index];
    if (expected === null && before) throw new UsageError('that endpoint name is already in use');
    if (expected && (!before || before.baseUrl !== expected.baseUrl || before.keyEnv !== expected.keyEnv)) {
      throw new UsageError('the endpoint changed while it was being edited — go back and open it again');
    }
    const provided = endpoint.models === undefined ? before?.models ?? [] : endpoint.models;
    let models = modelEntries(provided, before?.models, credential(address));
    if (before && (before.baseUrl !== address.baseUrl || before.keyEnv !== address.keyEnv)) {
      // Capability checks are against this URL and credential. Keep the model ids and prices, and check them again before use.
      models = models.map((model) => ({ ...model, capabilities: capabilitiesOf(), ok: false, note: 'endpoint changed — check the model again' }));
    }
    const saved = { ...address, models };
    if (index === -1) endpoints.push(saved);
    else endpoints[index] = saved;
    return saved;
  });
}

export function removeEndpoint(db, slug) {
  return changeEndpoints(db, (endpoints) => {
    const index = endpoints.findIndex((endpoint) => endpoint.slug === slug);
    if (index === -1) throw new UsageError(`no endpoint named ${slug}`);
    return endpoints.splice(index, 1)[0];
  });
}

function updateModels(db, slug, change, expected) {
  return changeEndpoints(db, (endpoints) => {
    const endpoint = endpoints.find((candidate) => candidate.slug === slug);
    if (!endpoint) throw new UsageError(`no endpoint named ${slug}`);
    if (expected && (endpoint.baseUrl !== expected.baseUrl || endpoint.keyEnv !== expected.keyEnv)) throw new UsageError(`endpoint ${slug} changed during the model check — check it again`);
    endpoint.models = change(endpoint.models, credential(endpoint));
    return endpoint;
  });
}

/** Model listings are optional and sometimes incomplete; keep the user's previously added ids when discovering. */
export function mergeEndpointModels(db, slug, models, { expected = null } = {}) {
  return updateModels(db, slug, (before, key) => {
    const entries = modelEntries(models, before, key);
    const found = new Set(entries.map((entry) => entry.id));
    return [...before.filter((entry) => !found.has(entry.id)), ...entries];
  }, expected);
}

export function setEndpointModel(db, slug, model, options) {
  return mergeEndpointModels(db, slug, [{ ...model, manual: true }], options);
}

export function removeEndpointModel(db, slug, id) {
  return updateModels(db, slug, (before) => {
    if (!before.some((model) => model.id === id)) throw new UsageError(`no model ${id} on endpoint ${slug}`);
    return before.filter((model) => model.id !== id);
  });
}
