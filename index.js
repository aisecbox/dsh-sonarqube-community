/**
 * Host half of `@aisecbox/dsh-sonarqube-community`.
 *
 * Two things live here:
 *
 *   1. Read-only SonarQube tools over the Community Build Web API. The token is
 *      resolved per operation from the DSH credential store (which falls back to
 *      the launching environment) and never enters configuration, a tool
 *      result or the conversation.
 *   2. The `/sonarqube-analyze` command, which turns the Session's own
 *      directory into a brief and admits it as an ordinary user prompt. The
 *      conversation and workspace "..." menus call this same command through
 *      `ctx.remote.commands.execute`, so a menu entry and a typed command
 *      cannot drift apart.
 *
 * The analysis itself is carried out by the agent with these tools (or with an
 * already-mounted SonarQube MCP), exactly like `@aisecbox/dsh-audit` delegates
 * its review to `aisecbox-cli` and the AiSecBox MCP.
 */

import { randomUUID } from 'node:crypto'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { buildBrief, detectProjectKey, detectRemote, parseArguments } from './brief.js'
import {
  ceTask,
  describeToken,
  formatHotspots,
  formatHotspot,
  formatIssues,
  formatMeasures,
  formatProjects,
  normalizeBaseUrl,
  runScan,
  sonarFetch,
} from './sonar.js'

export const inject = ['commands', 'tools']

/** Loader-validated configuration. It never holds a secret: `tokenRef` is a name. */
export const Config = z.object({
  baseUrl: z.string().default(''),
  mode: z.union(['api', 'mcp', 'auto']).default('auto'),
  tokenRef: z.string().default('SONARQUBE_TOKEN'),
  projectKey: z.string().default(''),
  allowScan: z.boolean().default(true),
  scannerCommand: z.string().default('sonar-scanner'),
  scannerArgs: z.array(z.string()).default([]),
  requestTimeoutMs: z.number().min(1000).max(120000).default(30000),
  maxResponseBytes: z.number().min(65536).max(20971520).default(5242880),
})

/** The human command, shared by the menu entries and by typed invocation. */
const COMMAND_NAME = 'sonarqube-analyze'

/** Default measure set: what an analysis report normally needs. */
const DEFAULT_METRICS = ['coverage', 'duplicated_lines_density', 'bugs', 'vulnerabilities', 'code_smells', 'security_hotspots']

/** Remove anything non-numeric from a paging argument and clamp it. */
function clampPage(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(Math.max(Math.trunc(number), min), max)
}

/**
 * Normalize the loader config into the frozen runtime shape.
 * Throws on an invalid `baseUrl` during activation, so Plugin Manager reports
 * it instead of every later tool call failing.
 * @param {Record<string, unknown> | undefined} raw - row config.
 * @returns {Readonly<Record<string, any>>} the runtime config.
 */
function resolveConfig(raw) {
  const source = raw ?? {}
  const mode = source.mode ?? 'auto'
  if (mode !== 'api' && mode !== 'mcp' && mode !== 'auto') {
    throw new Error(`mode debe ser api, mcp o auto (recibido ${String(mode)}).`)
  }
  const tokenRef = String(source.tokenRef ?? 'SONARQUBE_TOKEN').trim() || 'SONARQUBE_TOKEN'
  return Object.freeze({
    baseUrl: normalizeBaseUrl(source.baseUrl ?? process.env.SONARQUBE_URL ?? ''),
    mode,
    tokenRef,
    projectKey: String(source.projectKey ?? '').trim(),
    allowScan: source.allowScan !== false,
    scannerCommand: String(source.scannerCommand ?? 'sonar-scanner').trim() || 'sonar-scanner',
    scannerArgs: Array.isArray(source.scannerArgs) ? source.scannerArgs.map(String) : [],
    requestTimeoutMs: Number.isFinite(source.requestTimeoutMs) ? source.requestTimeoutMs : 30000,
    maxResponseBytes: Number.isFinite(source.maxResponseBytes) ? source.maxResponseBytes : 5242880,
  })
}

/** The Session directory a tool call should work in. */
function sessionDirectory(ctx, exec) {
  const directory = ctx.get('workingDirectory')
  const session = exec?.agent?.session
  if (directory !== undefined && session !== undefined) {
    try {
      const cwd = directory.get(session)
      if (typeof cwd === 'string' && cwd.length > 0) return cwd
    } catch {
      // Fall back to the header's directory when the service refuses this Session.
    }
  }
  const fromHeader = session?.meta?.cwd
  return typeof fromHeader === 'string' && fromHeader.length > 0 ? fromHeader : process.cwd()
}

/** A string tool result rendered as one text block. */
function textOutput() {
  return {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: String(value) }],
  }
}

/** An object tool result with a fixed property set. */
function objectOutput(properties, render) {
  return {
    schema: { type: 'object', additionalProperties: false, properties },
    render,
  }
}

/** `sonarqube_status`: instance health and token presence, anonymously readable. */
function statusTool(ctx, config) {
  return defineTool({
    name: 'sonarqube_status',
    description: 'Comprueba que la instancia SonarQube responde, devuelve su versión y si el plugin tiene un token configurado. Úsala antes de cualquier análisis.',
    parameters: {},
    output: objectOutput({
      status: { type: 'string', required: true },
      version: { type: 'string' },
      tokenConfigured: { type: 'boolean', required: true },
      tokenSource: { type: 'string' },
    }, (_args, value) => [{
      type: 'text',
      text: `SonarQube ${value.version === '' ? '(versión desconocida)' : value.version}: ${value.status} · token ${value.tokenConfigured ? 'configurado' : 'ausente'}${value.tokenSource === '' ? '' : ` (${value.tokenSource})`}`,
    }]),
    async execute(_args, exec) {
      if (config.baseUrl === '') {
        throw new Error('SonarQube no está configurado: define baseUrl en la fila del plugin o exporta SONARQUBE_URL.')
      }
      const [data, token] = await Promise.all([
        sonarFetch(ctx, config, '/api/system/status', {}, exec.signal, { auth: false }),
        describeToken(ctx, config),
      ])
      return {
        status: String(data?.status ?? 'UNKNOWN'),
        version: String(data?.version ?? ''),
        tokenConfigured: token.configured,
        tokenSource: token.source,
      }
    },
  })
}

/** `sonarqube_projects`: confirm access and resolve the project key. */
function projectsTool(ctx, config) {
  return defineTool({
    name: 'sonarqube_projects',
    description: 'Lista o busca proyectos visibles para el token. Sirve para confirmar la clave exacta del proyecto antes de analizarlo.',
    parameters: {
      query: { type: 'string', description: 'Texto a buscar; vacío lista los proyectos accesibles' },
      pageSize: { type: 'number', description: 'Resultados por página (1..500)' },
    },
    output: textOutput(),
    async execute(args, exec) {
      const data = await sonarFetch(ctx, config, '/api/projects/search', {
        q: args.query,
        ps: clampPage(args.pageSize, 100, 1, 500),
      }, exec.signal)
      return formatProjects(data, args.query)
    },
  })
}

/** `sonarqube_quality_gate`: status and failing conditions for the main analysis. */
function qualityGateTool(ctx, config) {
  return defineTool({
    name: 'sonarqube_quality_gate',
    description: 'Devuelve el quality gate del proyecto en su análisis principal y las condiciones que fallan. En Community Build no hay análisis por rama ni por pull request.',
    parameters: {
      projectKey: { type: 'string', required: true, description: 'Clave del proyecto en SonarQube' },
    },
    output: objectOutput({
      status: { type: 'string', required: true },
      summary: { type: 'string', required: true },
    }, (_args, value) => [{ type: 'text', text: `Quality gate: ${value.status}\n${value.summary}` }]),
    async execute(args, exec) {
      const data = await sonarFetch(ctx, config, '/api/qualitygates/project_status', {
        projectKey: args.projectKey,
      }, exec.signal)
      const projectStatus = data?.projectStatus ?? {}
      const conditions = Array.isArray(projectStatus.conditions) ? projectStatus.conditions : []
      const failing = conditions.filter((condition) => condition.status === 'ERROR' || condition.status === 'WARN')
      const summary = failing.length === 0
        ? 'Ninguna condición en error ni en aviso.'
        : failing.map((condition) => {
          const metric = condition.metricKey ?? condition.metric ?? '?'
          const comparator = condition.comparator ?? ''
          const threshold = condition.errorThreshold ?? condition.warningThreshold ?? condition.period?.value ?? '?'
          return `${metric} ${comparator} ${threshold} (actual ${condition.actualValue ?? '?'}) — ${condition.status}`
            .replace(/\s+/gu, ' ')
            .trim()
        }).join('\n')
      return { status: String(projectStatus.status ?? 'UNKNOWN'), summary }
    },
  })
}

/** `sonarqube_issues`: paginated open issues. */
function issuesTool(ctx, config) {
  return defineTool({
    name: 'sonarqube_issues',
    description: 'Lista los issues abiertos de un proyecto, paginados, con fichero, línea, severidad, tipo y regla. Pagina hasta `total` antes de sacar conclusiones.',
    parameters: {
      projectKey: { type: 'string', required: true, description: 'Clave del proyecto en SonarQube' },
      types: { type: 'string', description: 'CODE_SMELL,BUG,VULNERABILITY separados por coma' },
      severities: { type: 'string', description: 'BLOCKER,CRITICAL,MAJOR,MINOR,INFO separados por coma' },
      page: { type: 'number', description: 'Página, desde 1' },
      pageSize: { type: 'number', description: 'Resultados por página (1..500)' },
    },
    output: textOutput(),
    async execute(args, exec) {
      const data = await sonarFetch(ctx, config, '/api/issues/search', {
        componentKeys: args.projectKey,
        issueStatuses: 'OPEN,CONFIRMED',
        types: args.types,
        severities: args.severities,
        p: clampPage(args.page, 1, 1, 10000),
        ps: clampPage(args.pageSize, 100, 1, 500),
      }, exec.signal)
      return formatIssues(data, args.projectKey)
    },
  })
}

/** `sonarqube_hotspots`: Security Hotspots under review. */
function hotspotsTool(ctx, config) {
  return defineTool({
    name: 'sonarqube_hotspots',
    description: 'Lista los Security Hotspots de un proyecto (por defecto los que están TO_REVIEW), con fichero, línea y probabilidad.',
    parameters: {
      projectKey: { type: 'string', required: true, description: 'Clave del proyecto en SonarQube' },
      status: { type: 'string', description: 'TO_REVIEW (por defecto), REVIEWED o ALL' },
      page: { type: 'number', description: 'Página, desde 1' },
      pageSize: { type: 'number', description: 'Resultados por página (1..500)' },
    },
    output: textOutput(),
    async execute(args, exec) {
      const data = await sonarFetch(ctx, config, '/api/hotspots/search', {
        projectKey: args.projectKey,
        status: args.status ?? 'TO_REVIEW',
        p: clampPage(args.page, 1, 1, 10000),
        ps: clampPage(args.pageSize, 100, 1, 500),
      }, exec.signal)
      return formatHotspots(data, args.projectKey)
    },
  })
}

/** `sonarqube_hotspot`: one hotspot in full. */
function hotspotTool(ctx, config) {
  return defineTool({
    name: 'sonarqube_hotspot',
    description: 'Devuelve el detalle completo de un Security Hotspot concreto por su clave.',
    parameters: {
      key: { type: 'string', required: true, description: 'Clave del hotspot (campo key de sonarqube_hotspots)' },
    },
    output: textOutput(),
    async execute(args, exec) {
      const data = await sonarFetch(ctx, config, '/api/hotspots/show', { hotspot: args.key }, exec.signal)
      return formatHotspot(data)
    },
  })
}

/** `sonarqube_measures`: the metrics an analysis report normally needs. */
function measuresTool(ctx, config) {
  return defineTool({
    name: 'sonarqube_measures',
    description: 'Devuelve medidas del proyecto (cobertura, duplicación, bugs, vulnerabilities, code_smells, hotspots o métricas propias; máximo 20 claves).',
    parameters: {
      projectKey: { type: 'string', required: true, description: 'Clave del proyecto en SonarQube' },
      metricKeys: { type: 'string', description: 'Claves separadas por coma; por defecto el set habitual' },
    },
    output: textOutput(),
    async execute(args, exec) {
      const requested = typeof args.metricKeys === 'string' && args.metricKeys.trim() !== ''
        ? args.metricKeys.split(',').map((key) => key.trim()).filter((key) => key.length > 0)
        : DEFAULT_METRICS
      if (requested.length > 20) throw new Error('Como máximo 20 metricKeys por llamada.')
      const data = await sonarFetch(ctx, config, '/api/measures/component', {
        component: args.projectKey,
        metricKeys: requested.join(','),
      }, exec.signal)
      return formatMeasures(data, args.projectKey)
    },
  })
}

/** `sonarqube_run_scan`: run sonar-scanner with the token in the child env. */
function scanTool(ctx, config) {
  return defineTool({
    name: 'sonarqube_run_scan',
    description: 'Ejecuta sonar-scanner en el directorio de la sesión y devuelve la tarea de Compute Engine. Puede tardar minutos. El token viaja en el entorno del proceso, nunca en la línea de comandos.',
    parameters: {
      projectKey: { type: 'string', description: 'Clave del proyecto; por defecto la del repositorio' },
    },
    output: objectOutput({
      status: { type: 'string', required: true },
      taskId: { type: 'string', required: true },
      detail: { type: 'string', required: true },
    }, (_args, value) => [{ type: 'text', text: `${value.status}: ${value.detail}` }]),
    async execute(args, exec) {
      if (!config.allowScan) throw new Error('El escaneo está deshabilitado en este perfil (allowScan=false).')
      const cwd = sessionDirectory(ctx, exec)
      const projectKey = args.projectKey ?? (config.projectKey !== '' ? config.projectKey : await detectProjectKey(cwd))
      if (projectKey === undefined || projectKey === '') {
        throw new Error('No hay projectKey: pásalo como argumento o declara sonar.projectKey en sonar-project.properties.')
      }
      const result = await runScan(ctx, config, { cwd, projectKey, extraArgs: config.scannerArgs, signal: exec.signal })
      return result.ok
        ? { status: 'SCANNED', taskId: result.taskId, detail: `Análisis enviado a ${config.baseUrl}. ${result.taskId === '' ? 'No se pudo leer el id de la tarea; consulta el proyecto.' : `taskId ${result.taskId}; sondea sonarqube_ce_task.`}` }
        : { status: 'FAILED', taskId: result.taskId, detail: result.detail === '' ? 'sonar-scanner terminó con error sin salida.' : result.detail }
    },
  })
}

/** `sonarqube_ce_task`: follow the Compute Engine task the scanner queued. */
function ceTaskTool(ctx, config) {
  return defineTool({
    name: 'sonarqube_ce_task',
    description: 'Consulta una tarea de Compute Engine por su id y devuelve su estado (PENDING, IN_PROGRESS, SUCCESS, FAILED, CANCELED).',
    parameters: {
      taskId: { type: 'string', required: true, description: 'Id de la tarea devuelto por sonarqube_run_scan' },
    },
    output: objectOutput({
      status: { type: 'string', required: true },
      detail: { type: 'string', required: true },
    }, (_args, value) => [{ type: 'text', text: `${value.status} · ${value.detail}` }]),
    async execute(args, exec) {
      return ceTask(ctx, config, args.taskId, exec.signal)
    },
  })
}

/**
 * Register the tools and the command.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {Record<string, unknown> | undefined} rawConfig - row config.
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)

  // `mcp` mode leaves the API surface out: the instance and its token belong to
  // the already-mounted SonarQube MCP, and the brief is the only contribution.
  const apiEnabled = config.mode !== 'mcp' && config.baseUrl !== ''
  const tools = [statusTool(ctx, config)]
  if (apiEnabled) {
    tools.push(
      projectsTool(ctx, config),
      qualityGateTool(ctx, config),
      issuesTool(ctx, config),
      hotspotsTool(ctx, config),
      hotspotTool(ctx, config),
      measuresTool(ctx, config),
    )
    if (config.allowScan) tools.push(scanTool(ctx, config), ceTaskTool(ctx, config))
  }

  for (const tool of tools) {
    ctx.effect(() => ctx.tools.register(tool), `aisecbox-sonarqube-community / ${tool.name}`)
  }

  ctx.effect(() => ctx.commands.register({
    name: COMMAND_NAME,
    description: 'Analiza el proyecto con SonarQube Community Build: quality gate, issues, hotspots y medidas; opcionalmente lanza sonar-scanner. Después resume y propone arreglos, sin tocar SonarQube.',
    input: { hint: '[--only gate|issues|hotspots|measures|scan] [--project KEY]' },
    recordInput: false,
    async handler(invocation) {
      const session = invocation.agent.session
      const controller = ctx.get('sessionController')
      if (controller === undefined || typeof controller.prompt !== 'function') {
        return { kind: 'error', text: 'El análisis con SonarQube necesita el servicio Session Controller, que no está compuesto en este perfil.' }
      }

      const parsed = parseArguments(invocation.rawInput)
      if (parsed.error !== undefined) return { kind: 'error', text: parsed.error }

      const directory = ctx.get('workingDirectory')
      let cwd = session.meta?.cwd ?? ''
      try {
        if (directory !== undefined) cwd = directory.get(session)
      } catch {
        // Fall back to the header's directory when the service refuses this Session.
      }
      if (cwd.length === 0) {
        return { kind: 'error', text: 'Esta sesión no tiene directorio de trabajo, así que no hay proyecto que analizar.' }
      }

      const projectKey = parsed.projectKey ?? (config.projectKey !== '' ? config.projectKey : await detectProjectKey(cwd))
      const remote = await detectRemote(cwd)
      const token = await describeToken(ctx, config)
      const baseUrl = config.baseUrl !== '' ? config.baseUrl : String(process.env.SONARQUBE_URL ?? '')
      const text = buildBrief({
        cwd,
        baseUrl,
        projectKey,
        remote,
        only: parsed.only,
        tokenConfigured: token.configured,
        allowScan: config.allowScan,
      })

      try {
        await controller.prompt({
          requestId: randomUUID(),
          sessionId: session.id,
          mode: 'queue',
          content: [{ type: 'text', text }],
        }, invocation.signal)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return { kind: 'error', text: `No se pudo iniciar el análisis con SonarQube: ${message}` }
      }

      return {
        kind: 'success',
        text: parsed.only === undefined
          ? 'Análisis con SonarQube iniciado: gate, issues, hotspots y medidas.'
          : `Análisis con SonarQube iniciado solo para ${parsed.only}.`,
      }
    },
  }), `aisecbox-sonarqube-community /${COMMAND_NAME}`)
}
