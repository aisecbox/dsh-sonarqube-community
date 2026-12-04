# Análisis con SonarQube

Complemento (bundle) para DeepSeek Harness que lleva SonarQube Community Build
a la app: un menú «Analizar con SonarQube» en el workspace y en la conversación,
el comando `/sonarqube-analyze` y tools de lectura para que el agente prepare un
informe real (quality gate, issues, hotspots y medidas).

No sustituye a SonarQube ni analiza por su cuenta: lee la instancia y, si se lo
piden, lanza `sonar-scanner` con el token en el entorno del proceso hijo.

## Dónde aparece

| Sitio | Etiqueta | Qué hace |
| --- | --- | --- |
| Menú «...» de un workspace | **Analizar con SonarQube** | Abre una conversación nueva en ese proyecto y lanza el análisis ahí. |
| Menú «...» de una conversación | **Analizar con SonarQube** | Lanza el análisis en esa conversación, con su directorio. |
| Comando | `/sonarqube-analyze` | Lo mismo, escrito a mano. |

```text
/sonarqube-analyze                          análisis completo
/sonarqube-analyze --only gate              solo quality gate
/sonarqube-analyze --only issues            solo issues
/sonarqube-analyze --only hotspots          solo Security Hotspots
/sonarqube-analyze --only measures          solo medidas
/sonarqube-analyze --only scan              solo lanzar el escaneo
/sonarqube-analyze --project acme-api       otra clave de proyecto
```

El complemento **no** ejecuta los escaneos por su cuenta: prepara el brief con el
contexto del proyecto y lo admite como prompt de usuario. El agente hace el
trabajo con las tools `sonarqube_*` (o con un MCP de SonarQube ya montado), con
el modelo y el modo de permisos de esa conversación.

## Configuración

Solo lo no secreto. La fila del bundle no lleva `config`; añade la tuya en el
patch del perfil, que sustituye la configuración completa y deja que el esquema
ponga los valores por defecto:

```yaml
- id: aisecbox-sonarqube-community
  name: '@aisecbox/dsh-sonarqube-community'
  config:
    baseUrl: 'https://sonarqube.example.com'
    mode: api
    projectKey: ''
    allowScan: true
```

| Campo | Por defecto | Para qué |
| --- | --- | --- |
| `baseUrl` | `''` (o `SONARQUBE_URL`) | Origen de la instancia; admite prefijo de ruta. Debe ser `https` (solo `http` en loopback). |
| `mode` | `auto` | `api` usa las tools del plugin; `mcp` deja el trabajo al MCP montado; `auto` usa la API si hay `baseUrl`. |
| `tokenRef` | `SONARQUBE_TOKEN` | **Nombre** de la credencial, nunca el valor. |
| `projectKey` | `''` | Clave por defecto; si falta se lee de `sonar-project.properties` o de `package.json`. |
| `allowScan` | `true` | Habilita `sonarqube_run_scan` (necesita `sonar-scanner` en el `PATH`). |
| `scannerCommand` | `sonar-scanner` | Ejecutable del escáner. |
| `scannerArgs` | `[]` | Argumentos extra para `sonar-scanner`. |
| `requestTimeoutMs` | `30000` | Tiempo máximo por petición HTTP. |
| `maxResponseBytes` | `5242880` | Tope de respuesta; evita que una consulta ancha llene el contexto. |

## Credenciales

El token vive en el almacén de credenciales de DSH (`ctx.credentials`) o en el
entorno del proceso `dsh`, y se resuelve **por operación**:

```sh
export SONARQUBE_TOKEN='squ_…'   # antes de lanzar dsh, o guárdalo en DSH
```

Reglas que el complemento aplica:

- Nunca escribe el token en configuración, en el prompt, en un resultado de tool
  ni en un log; los mensajes de error son por código HTTP, sin cuerpo.
- `sonar-scanner` lo recibe por `env` del proceso hijo, nunca con
  `-Dsonar.token=…`, así que no aparece en `ps` ni en el historial.
- Las peticiones usan `Authorization: Bearer`, sin redirecciones
  (`redirect: 'error'`), con timeout y tope de bytes.
- `baseUrl` no se lee del repositorio: si un fichero versionado pudiera
  redirigir la instancia, el token acabaría en otro host.

Usa un token de usuario dedicado, con permiso de solo lectura sobre el proyecto
(y «Execute Analysis» solo si vas a lanzar escaneos). Rótalo si alguna vez
aparece en un fichero o en una transcripción.

## Tools

| Tool | Endpoint | Notas |
| --- | --- | --- |
| `sonarqube_status` | `/api/system/status` | Sin token; informa también si hay credencial. |
| `sonarqube_projects` | `/api/projects/search` | Confirma la clave del proyecto. |
| `sonarqube_quality_gate` | `/api/qualitygates/project_status` | Solo análisis principal: Community Build no tiene ramas ni PR. |
| `sonarqube_issues` | `/api/issues/search` | Paginado, `ps` máximo 500. |
| `sonarqube_hotspots` | `/api/hotspots/search` | `TO_REVIEW` por defecto. |
| `sonarqube_hotspot` | `/api/hotspots/show` | Detalle de uno. |
| `sonarqube_measures` | `/api/measures/component` | Máximo 20 métricas. |
| `sonarqube_run_scan` | `sonar-scanner` + CE | Requiere `allowScan`; puede tardar minutos. |
| `sonarqube_ce_task` | `/api/ce/task` | Estado de la tarea del escaneo. |

Todas son de solo lectura sobre SonarQube, salvo el escaneo, que solo envía un
análisis. El complemento no cambia estados de issues ni de hotspots.

## Límites

- Community Build no tiene análisis por rama ni por pull request: no pidas
  comparaciones contra `main` que la edición no calcula.
- El quality gate mide código nuevo; no es el censo de la deuda acumulada.
- `sonarqube_run_scan` bloquea la tool mientras corre el escáner. Si tarda
  demasiado, lánzalo desde una terminal con `SONAR_TOKEN` exportado.
- El brief está en español, igual que el resto de bundles de AiSecBox; las
  etiquetas del menú sí están traducidas (es/en).
- Desactivar el bundle quita las entradas, el comando y las tools; no toca el
  proyecto analizado.

## Verificación

1. Instala en un perfil desechable, no en el que uses a diario.
2. Comprueba que el menú «...» del workspace y el de la conversación muestran
   «Analizar con SonarQube».
3. Ejecuta `/sonarqube-analyze --only gate` en un repo con
   `sonar-project.properties` y confirma que el informe cita datos reales.
4. Busca el token en la transcripción y en el log de la sesión: no debe
   aparecer.
5. Desactiva el bundle y confirma que desaparecen las entradas y las tools.
