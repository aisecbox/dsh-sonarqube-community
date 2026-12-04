# @aisecbox/dsh-sonarqube-community

[![npm](https://img.shields.io/npm/v/@aisecbox/dsh-sonarqube-community)](https://www.npmjs.com/package/@aisecbox/dsh-sonarqube-community)
[![license](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)
[![dsh](https://img.shields.io/badge/dsh-%3E%3D0.2.0%20%3C0.3.0-0b7285)](https://github.com/deepseek-ai/dsh)

Complemento (bundle) para [DeepSeek Harness](https://github.com/deepseek-ai/dsh)
que lleva **SonarQube Community Build** a la app: análisis del proyecto desde el
menú «...» del workspace, el comando `/sonarqube-analyze` y tools de lectura para
quality gate, issues, hotspots y medidas.

Repositorio: [`aisecbox/dsh-sonarqube-community`](https://github.com/aisecbox/dsh-sonarqube-community).

## Instalación

```sh
dsh plugin --profile <perfil> add @aisecbox/dsh-sonarqube-community
```

Sustituye `<perfil>` por el que uses (`desktop`, `web`, el que sea). También
funciona desde este repositorio, sin pasar por npm:

```sh
dsh plugin --profile <perfil> add github:aisecbox/dsh-sonarqube-community
```

El paquete es JavaScript plano, sin `prepare` ni scripts de build, así que la
instalación desde GitHub no pide `allowBuilds`. Reinicia DSH si el perfil ya
estaba abierto; el cliente web necesita además recargar la página.

Desinstalar:

```sh
dsh plugin --profile <perfil> remove @aisecbox/dsh-sonarqube-community
```

## Configuración mínima

El bundle no lleva credenciales ni configuración. Añade en el patch del perfil
solo lo que difiera de los valores por defecto:

```yaml
- id: aisecbox-sonarqube-community
  name: '@aisecbox/dsh-sonarqube-community'
  config:
    baseUrl: 'https://sonarqube.example.com'
```

Y exporta el token **antes** de lanzar dsh (o guárdalo en el almacén de
credenciales de DSH):

```sh
export SONARQUBE_TOKEN='squ_…'
```

Nunca pongas el token en `cordis.patch.yml` ni en un fichero del repositorio.
`tokenRef` es el **nombre** de la credencial, no su valor.

| Campo | Por defecto | Para qué |
| --- | --- | --- |
| `baseUrl` | `''` o `SONARQUBE_URL` | Origen de la instancia (`https`; `http` solo en loopback). |
| `mode` | `auto` | `api`, `mcp` o `auto`. |
| `tokenRef` | `SONARQUBE_TOKEN` | Nombre de la credencial. |
| `projectKey` | `''` | Clave por defecto; si falta, se detecta del repo. |
| `allowScan` | `true` | Habilita `sonarqube_run_scan`. |
| `scannerCommand` | `sonar-scanner` | Ejecutable del escáner. |
| `scannerArgs` | `[]` | Argumentos extra del escáner. |
| `requestTimeoutMs` | `30000` | Timeout por petición. |
| `maxResponseBytes` | `5242880` | Tope de respuesta. |

## Dónde aparece

| Sitio | Etiqueta | Qué hace |
| --- | --- | --- |
| Menú «...» de un workspace | **Analizar con SonarQube** | Abre una conversación nueva en ese proyecto y lanza el análisis. |
| Menú «...» de una conversación | **Analizar con SonarQube** | Lanza el análisis en esa conversación. |
| Comando | `/sonarqube-analyze` | Igual, escrito a mano. |

```text
/sonarqube-analyze
/sonarqube-analyze --only gate|issues|hotspots|measures|scan
/sonarqube-analyze --project <projectKey>
```

El complemento **no** ejecuta los escaneos por su cuenta: prepara el brief con el
contexto del proyecto y lo admite como prompt de usuario. El agente hace el
trabajo con las tools `sonarqube_*` o con un MCP de SonarQube ya montado.

## Qué incluye el brief

1. **Preflight**: `sonarqube_status`; si no hay instancia o token, se detiene y
   lo dice.
2. **Clave del proyecto**: `sonarqube_projects` o `sonar-project.properties`.
3. **Escaneo** (opcional, `--only scan` o sin análisis previo):
   `sonarqube_run_scan` y sondeo con `sonarqube_ce_task`.
4. **Quality gate** del análisis principal.
5. **Issues** paginados hasta `total`, agrupados por tipo y severidad.
6. **Security Hotspots** en `TO_REVIEW` y detalle de los concretos.
7. **Medidas**: cobertura, duplicación, bugs, vulnerabilities, code_smells,
   hotspots.
8. **Triaje**: fixtures, snapshots, artefactos y código de terceros no se
   «arreglan».
9. **Informe** con tabla, top de ficheros y propuestas, sin commit.

## Requisitos

- Una instancia de SonarQube Community Build accesible por HTTPS.
- Un token de usuario con permiso de lectura sobre el proyecto (y «Execute
  Analysis» solo si vas a lanzar escaneos).
- `sonar-scanner` en el `PATH` del Host, solo para `sonarqube_run_scan`.
- DSH `>=0.2.0 <0.3.0` (lo declara `engines.dsh`).

## Seguridad

- El token no se guarda en configuración, no viaja en el prompt y no se
  devuelve en resultados ni errores.
- El escáner lo recibe por `env` del proceso hijo, nunca en `argv`.
- Las peticiones usan `Authorization: Bearer`, `redirect: 'error'`, timeout y
  tope de bytes; los errores se construyen por código HTTP, sin cuerpo.
- `baseUrl` no se lee del repositorio: un fichero versionado no puede redirigir
  el token a otro host.
- No cambia estados de issues ni de hotspots: es de solo lectura sobre
  SonarQube, salvo enviar un análisis.

## Límites

- Community Build no analiza ramas ni pull requests: no hay comparación con
  `main` en esa edición.
- El quality gate mide código nuevo, no el censo de deuda.
- `sonarqube_run_scan` bloquea mientras corre el escáner; si tarda demasiado,
  lánzalo desde una terminal con `SONAR_TOKEN` exportado.
- El brief está en español; las etiquetas del menú están en es/en.

## Desarrollo

Sin dependencias de runtime ni build:

```sh
node --check index.js
node --check sonar.js
node --check brief.js
node --check client.js
node scripts/check-manifest.mjs   # contrato del bundle, assets y metadatos
npm pack --dry-run                # qué se publica
```

El workflow [validate](.github/workflows/validate.yml) ejecuta esas
comprobaciones en cada push y pull request.

Prueba local en un perfil desechable:

```sh
dsh plugin --profile demo add .
```

Publicar: crea un GitHub Release con un tag `vX.Y.Z` que coincida con la versión
de `package.json`. El workflow [publish](.github/workflows/publish.yml)
comprueba el tag, repite los checks y **envía la versión a staging** con
`npm stage publish` (un pre-release va al dist-tag `next`).

El token de la organización es *stage-only*: puede enviar, no publicar. Un
mantenedor aprueba con 2FA:

```sh
npm stage list
npm stage approve <stage-id>     # pide el OTP
```

o en la web del paquete → **Staged publishes** → **Approve**. Hasta entonces npm
muestra el placeholder `0.0.0-stage` y el registro devuelve 404 para la versión.
Necesita el secreto `NPM_TOKEN` (de organización, seleccionado para este repo).

## Licencia

Apache-2.0. Ver [LICENSE](LICENSE) y
[THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
