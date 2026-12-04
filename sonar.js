/**
 * Shared SonarQube access for `@aisecbox/dsh-sonarqube-community`.
 *
 * One module owns everything that could leak or hang:
 *   - the token leaves this module only as an `Authorization` header or as the
 *     environment of the scanner child process — never as a value returned to
 *     the model, a log line or an argv entry;
 *   - every request has a timeout, a response-size cap and `redirect: 'error'`,
 *     so a compromised or misconfigured endpoint cannot bounce the token to
 *     another origin;
 *   - HTTP failures become short, safe messages that never include the body.
 *
 * The Web API surface used here is the one SonarQube Community Build exposes;
 * `branch`/`pullRequest` parameters are deliberately absent because branch
 * analysis is a Developer Edition feature.
 */

import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { credentialRef } from '@deepseek-ai/dsh-credentials'

/** SonarQube user tokens look like `squ_` + hex. Redact anything that matches. */
const TOKEN_LIKE = /\bsqu_[A-Za-z0-9]{8,}\b/gu

/** Hosts allowed to use plain http; everything else must be https. */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

/** Remove token-shaped substrings from text that may reach the model. */
export function redact(value) {
  return String(value ?? '').replace(TOKEN_LIKE, 'squ_***')
}

/**
 * Validate and canonicalize a SonarQube base URL.
 * Accepts a path prefix (`https://host/sonar`) but forbids embedded
 * credentials, query strings and fragments; plain http is loopback-only.
 * @param {string} raw - configured or environment value.
 * @returns {string} the normalized URL, or '' when unset.
 */
export function normalizeBaseUrl(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return ''
  let url
  try {
    url = new URL(text)
  } catch {
    throw new Error(`baseUrl no es una URL válida: ${text}`)
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) {
    throw new Error('baseUrl debe ser https (solo se admite http en localhost).')
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error('baseUrl no puede llevar credenciales embebidas: usa el almacén de credenciales de DSH.')
  }
  if (url.search !== '' || url.hash !== '') {
    throw new Error('baseUrl no puede llevar query ni fragmento: es solo origen y, si hace falta, prefijo de ruta.')
  }
  const path = url.pathname.replace(/\/+$/u, '')
  return `${url.origin}${path === '/' ? '' : path}`
}

/**
 * Resolve the credential reference once so a bad `tokenRef` fails loudly.
 * @param {{ tokenRef: string }} config - resolved plugin config.
 * @returns {import('@deepseek-ai/dsh-credentials').CredentialRef | undefined}
 */
function tokenRefOf(config) {
  try {
    return credentialRef(config.tokenRef)
  } catch {
    return undefined
  }
}

/**
 * Report whether a token is available without exposing it.
 * `describe()` never returns the value; `source` is the generic origin label
 * (`stored`, `environment`, ...) supplied by the credential provider.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @param {{ tokenRef: string }} config - resolved plugin config.
 * @returns {Promise<{ configured: boolean, source: string }>}
 */
export async function describeToken(ctx, config) {
  const credentials = ctx.get('credentials')
  if (credentials === undefined) return { configured: false, source: 'unavailable' }
  const ref = tokenRefOf(config)
  if (ref === undefined) return { configured: false, source: 'invalid-token-ref' }
  try {
    const info = await credentials.describe(ref)
    return {
      configured: info?.configured === true,
      source: typeof info?.source === 'string' && info.source.length > 0 ? info.source : 'unknown',
    }
  } catch {
    return { configured: false, source: 'error' }
  }
}

/**
 * Resolve the token for one operation.
 * The stored credential outranks the launching environment by the credential
 * service's own rules, so rotating the token needs no configuration edit.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @param {{ tokenRef: string }} config - resolved plugin config.
 * @returns {Promise<string>} the token; callers must not log or return it.
 */
export async function resolveToken(ctx, config) {
  const credentials = ctx.get('credentials')
  if (credentials === undefined) {
    throw new Error('El servicio de credenciales de DSH no está montado en este perfil, así que SonarQube no puede autenticarse.')
  }
  const ref = tokenRefOf(config)
  if (ref === undefined) {
    throw new Error(`tokenRef debe ser un nombre de variable POSIX (por ejemplo SONARQUBE_TOKEN), no "${config.tokenRef}".`)
  }
  const hit = await credentials.resolve(ref)
  const value = hit === undefined ? undefined : hit.value
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`Falta la credencial ${config.tokenRef}: expórtala antes de lanzar dsh o guárdala en el almacén de credenciales de DSH.`)
  }
  return value
}

/**
 * Read a response body with a hard byte ceiling.
 * @param {Response} response - fetch response.
 * @param {number} maxBytes - configured cap.
 * @returns {Promise<string>} the decoded UTF-8 body.
 */
async function readCapped(response, maxBytes) {
  if (response.body === null) return ''
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel()
      throw new Error(`La respuesta de SonarQube supera el límite de ${maxBytes} bytes; pide menos resultados por página.`)
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * Turn an HTTP status into a short message that leaks no body content.
 * @param {number} status - response status.
 * @param {Headers} headers - response headers (only `Retry-After` is read).
 * @returns {string} the safe message.
 */
function httpError(status, headers) {
  if (status === 401) return 'El token de SonarQube no es válido o ha caducado (HTTP 401).'
  if (status === 403) return 'El token no tiene permiso para ese proyecto o esa operación (HTTP 403).'
  if (status === 404) return 'SonarQube no encuentra el proyecto o el recurso pedido (HTTP 404). Revisa projectKey y baseUrl.'
  if (status === 429) {
    const retry = headers?.get?.('retry-after')
    return `SonarQube está limitando peticiones (HTTP 429)${retry ? `; reintenta en ${retry} s` : ''}.`
  }
  if (status >= 500) return `La instancia SonarQube no está disponible (HTTP ${status}).`
  return `SonarQube devolvió HTTP ${status}.`
}

/**
 * Perform one authenticated Web API call.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @param {{ baseUrl: string, requestTimeoutMs: number, maxResponseBytes: number, tokenRef: string }} config - resolved config.
 * @param {string} path - API path starting with `/api/`.
 * @param {Record<string, unknown>} [query] - query parameters; empty values are skipped.
 * @param {AbortSignal | undefined} [signal] - caller cancellation.
 * @param {{ auth?: boolean }} [options] - pass `auth: false` for anonymous endpoints.
 * @returns {Promise<any>} the parsed JSON body.
 */
export async function sonarFetch(ctx, config, path, query, signal, options = {}) {
  if (config.baseUrl === '') {
    throw new Error('SonarQube no está configurado: define baseUrl en la fila del plugin o exporta SONARQUBE_URL.')
  }
  const url = new URL(`${config.baseUrl}${path}`)
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined || value === null || value === '') continue
    url.searchParams.set(key, String(value))
  }
  const headers = { accept: 'application/json' }
  if (options.auth !== false) headers.authorization = `Bearer ${await resolveToken(ctx, config)}`

  const timeout = AbortSignal.timeout(config.requestTimeoutMs)
  const composed = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
  let response
  try {
    response = await fetch(url, { headers, signal: composed, redirect: 'error' })
  } catch (error) {
    if (signal !== undefined && signal.aborted) throw error
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw new Error(`SonarQube no respondió en ${config.requestTimeoutMs} ms.`)
    }
    throw new Error(`No se pudo conectar con ${new URL(config.baseUrl).origin}. Comprueba baseUrl y la red.`)
  }
  if (!response.ok) throw new Error(httpError(response.status, response.headers))
  const text = await readCapped(response, config.maxResponseBytes)
  try {
    return text === '' ? {} : JSON.parse(text)
  } catch {
    throw new Error('SonarQube devolvió una respuesta que no es JSON.')
  }
}

/** Read a collected subprocess stream without throwing. */
function readAll(reader) {
  if (reader === undefined) return ''
  try {
    return reader.readFrom(0).text
  } catch {
    return ''
  }
}

/** Keep the last `limit` characters of a text. */
function tail(text, limit) {
  const value = String(text ?? '').trim()
  return value.length <= limit ? value : value.slice(-limit)
}

/**
 * Run `sonar-scanner` from a Session directory.
 * The token travels in the child's environment, never in `argv`, so it stays
 * out of `ps`, shell history and any logged command line. `SONAR_USER_HOME`
 * points inside the workspace because the scanner cannot write the sandbox's
 * home directory.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @param {{ baseUrl: string, scannerCommand: string, tokenRef: string }} config - resolved config.
 * @param {{ cwd: string, projectKey: string, extraArgs?: string[], signal?: AbortSignal }} request - scan request.
 * @returns {Promise<{ ok: boolean, taskId: string, detail: string }>}
 */
export async function runScan(ctx, config, { cwd, projectKey, extraArgs = [], signal }) {
  const subprocess = ctx.get('subprocess')
  if (subprocess === undefined) {
    throw new Error('El servicio de subprocesos no está montado en este perfil; lanza `sonar-scanner` desde una terminal.')
  }
  const token = await resolveToken(ctx, config)
  let executable
  try {
    executable = await subprocess.resolveExecutable(config.scannerCommand, { PATH: process.env.PATH ?? '' }, signal)
  } catch {
    throw new Error(`No encuentro «${config.scannerCommand}» en el PATH del Host.`)
  }

  const userHome = join(cwd, '.sonar-user-home')
  await mkdir(userHome, { recursive: true })

  const argv = [executable, `-Dsonar.host.url=${config.baseUrl}`, `-Dsonar.projectKey=${projectKey}`, ...extraArgs]
  const handle = subprocess.spawn({
    argv,
    cwd,
    env: {
      ...process.env,
      SONAR_TOKEN: token,
      SONAR_HOST_URL: config.baseUrl,
      SONAR_USER_HOME: userHome,
    },
    stdio: {
      stdin: 'ignore',
      stdout: { maxBytes: 1 << 20 },
      stderr: { maxBytes: 1 << 20 },
    },
    graceMs: 5000,
    signal,
  })

  let outcome
  try {
    outcome = await handle.done
  } catch (error) {
    throw new Error(`sonar-scanner no pudo ejecutarse: ${redact(error?.message ?? error)}`)
  }

  const stdout = readAll(handle.collected.stdout)
  const stderr = readAll(handle.collected.stderr)
  const taskId = /api\/ce\/task\?id=([A-Za-z0-9_-]+)/u.exec(`${stdout}\n${stderr}`)?.[1] ?? ''
  if (outcome.exitCode !== 0) {
    return { ok: false, taskId, detail: redact(tail(stderr === '' ? stdout : stderr, 800)) }
  }
  return { ok: true, taskId, detail: redact(tail(stdout, 500)) }
}

/**
 * Read one Compute Engine task.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @param {{ baseUrl: string, requestTimeoutMs: number, maxResponseBytes: number, tokenRef: string }} config - resolved config.
 * @param {string} taskId - CE task id reported by the scanner.
 * @param {AbortSignal | undefined} signal - caller cancellation.
 * @returns {Promise<{ status: string, detail: string }>}
 */
export async function ceTask(ctx, config, taskId, signal) {
  const data = await sonarFetch(ctx, config, '/api/ce/task', { id: taskId }, signal)
  const task = data?.task ?? {}
  const parts = [
    `Tarea ${taskId}`,
    task.analysisId ? `analysisId ${task.analysisId}` : '',
    task.errorMessage ? `error: ${redact(task.errorMessage)}` : '',
    task.executedAt ? `ejecutada ${task.executedAt}` : '',
  ].filter((part) => part !== '')
  return { status: String(task.status ?? 'UNKNOWN'), detail: parts.join(' · ') }
}

/** Format a `/api/projects/search` page as model-readable text. */
export function formatProjects(data, query) {
  const components = Array.isArray(data?.components) ? data.components : []
  const total = data?.paging?.total ?? components.length
  if (components.length === 0) return `Sin proyectos para «${query ?? ''}» (total 0).`
  const lines = components.map((component) => `- ${component.key} — ${component.name ?? component.key} (${component.qualifier ?? '?'})`)
  return `Proyectos (${components.length} de ${total}):\n${lines.join('\n')}`
}

/** Format an `/api/issues/search` page as model-readable text. */
export function formatIssues(data, projectKey) {
  const issues = Array.isArray(data?.issues) ? data.issues : []
  const total = data?.total ?? issues.length
  const page = data?.paging?.pageIndex ?? 1
  const pageSize = data?.paging?.pageSize ?? issues.length
  if (issues.length === 0) return `Sin issues abiertos en ${projectKey} (total ${total}).`
  const lines = issues.map((issue) => {
    const component = String(issue.component ?? projectKey)
    const file = component.startsWith(`${projectKey}:`) ? component.slice(projectKey.length + 1) : component
    const line = issue.line ?? issue.textRange?.startLine
    const where = line === undefined || line === null ? file : `${file}:${line}`
    return `- [${issue.severity ?? '?'}] ${issue.type ?? '?'} ${issue.rule ?? '?'} — ${where} — ${redact(issue.message ?? '')}`
  })
  return `Issues abiertos de ${projectKey}: total ${total}, página ${page} (${pageSize} por página).\n${lines.join('\n')}`
}

/** Format a `/api/hotspots/search` page as model-readable text. */
export function formatHotspots(data, projectKey) {
  const hotspots = Array.isArray(data?.hotspots) ? data.hotspots : []
  const total = data?.paging?.total ?? hotspots.length
  if (hotspots.length === 0) return `Sin Security Hotspots en ${projectKey} (total 0).`
  const lines = hotspots.map((hotspot) => {
    const component = String(hotspot.component ?? projectKey)
    const file = component.startsWith(`${projectKey}:`) ? component.slice(projectKey.length + 1) : component
    const line = hotspot.line ?? hotspot.textRange?.startLine
    const where = line === undefined || line === null ? file : `${file}:${line}`
    return `- ${hotspot.key} [${hotspot.vulnerabilityProbability ?? '?'}] ${hotspot.securityCategory ?? ''} — ${where} — ${redact(hotspot.message ?? '')}`
  })
  return `Security Hotspots de ${projectKey}: ${hotspots.length} de ${total}.\n${lines.join('\n')}`
}

/** Format one `/api/hotspots/show` response. */
export function formatHotspot(data) {
  const hotspot = data ?? {}
  const component = hotspot.component ?? {}
  const line = hotspot.line ?? hotspot.textRange?.startLine
  return [
    `Hotspot ${hotspot.key ?? '?'} (${hotspot.status ?? '?'})`,
    `Regla: ${hotspot.rule?.key ?? hotspot.ruleKey ?? '?'}`,
    `Severidad: ${hotspot.vulnerabilityProbability ?? '?'} · categoría ${hotspot.securityCategory ?? '?'}`,
    `Fichero: ${component.path ?? component.key ?? '?'}${line === undefined || line === null ? '' : `:${line}`}`,
    redact(hotspot.message ?? ''),
  ].join('\n')
}

/** Format an `/api/measures/component` response as model-readable text. */
export function formatMeasures(data, projectKey) {
  const measures = Array.isArray(data?.component?.measures) ? data.component.measures : []
  if (measures.length === 0) return `Sin medidas para ${projectKey} (¿proyecto todavía sin analizar?).`
  return `Medidas de ${projectKey}:\n${measures.map((measure) => `- ${measure.metric}: ${measure.value ?? '—'}`).join('\n')}`
}
