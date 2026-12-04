# Changelog

## 0.1.1

- Corrige el resumen del quality gate: usa `metricKey` (la API no devuelve
  `metric`) y muestra umbral y valor real de cada condición en error.

## 0.1.0

- Primera versión publicable.
- Entrada **Analizar con SonarQube** en el menú «...» de un workspace y de una
  conversación, y comando `/sonarqube-analyze` con
  `--only gate|issues|hotspots|measures|scan` y `--project KEY`.
- Tools de lectura `sonarqube_status`, `sonarqube_projects`,
  `sonarqube_quality_gate`, `sonarqube_issues`, `sonarqube_hotspots`,
  `sonarqube_hotspot` y `sonarqube_measures`; más `sonarqube_run_scan` y
  `sonarqube_ce_task` para enviar un análisis y seguir su tarea.
- Token resuelto desde el almacén de credenciales de DSH o el entorno: nunca en
  configuración, en el prompt ni en `argv`.
- `baseUrl` validado (HTTPS, sin credenciales embebidas, sin redirecciones) y
  tope de tiempo y de tamaño por respuesta.
