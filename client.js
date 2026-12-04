/**
 * Browser half of `@aisecbox/dsh-sonarqube-community`.
 *
 * Adds one action to the menus the app already ships for a conversation and
 * for a workspace, both labelled "Analyze with SonarQube" and marked with the
 * same sonar glyph:
 *   - a conversation row's "..." menu starts the analysis in that conversation;
 *   - a workspace header's "..." menu opens a new conversation in that project
 *     and starts the analysis there.
 *
 * Both call the same Host command (`/sonarqube-analyze`) through the Remote
 * commands service, so the menu entry, a typed command and the Host brief stay
 * one operation. The command writes the analysis brief into the conversation
 * as a normal user prompt; this module only navigates and reports failures.
 */

window.__ModuleLoader__.load({
  id: '@aisecbox/dsh-sonarqube-community',
  factory(require) {
    const NS = 'aisecboxSonarqube'
    const React = require('react')
    const h = React.createElement

    /**
     * Sonar rings drawn with `currentColor`, so the menu's own text color keeps
     * them legible in light and dark themes.
     * @returns {import('react').ReactElement} the 16px analysis glyph.
     */
    function AnalyzeIcon() {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: 16,
        height: 16,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        focusable: false,
        style: { display: 'block' },
      },
      h('circle', { cx: 3.2, cy: 8, r: 1.3, fill: 'currentColor', stroke: 'none' }),
      h('path', { d: 'M6.1 4.9a4.6 4.6 0 0 1 0 6.2' }),
      h('path', { d: 'M8.9 2.7a8 8 0 0 1 0 10.6' }))
    }

    /** Analysis action label and failure copy, per supported locale. */
    const EN = {
      'menu.analyze': 'Analyze with SonarQube',
      'failed': 'Could not start the SonarQube analysis. Check baseUrl and the SonarQube token, then retry.',
    }
    const ES = {
      'menu.analyze': 'Analizar con SonarQube',
      'failed': 'No se pudo iniciar el análisis con SonarQube. Revisa baseUrl y el token de SonarQube, y vuelve a intentarlo.',
    }

    /** Command line shared with the Host definition. */
    const COMMAND_LINE = '/sonarqube-analyze'

    /** Icon key the shared popup dispatches through the `contextMenu.icon` slot. */
    const ICON_KEY = 'aisecbox-sonarqube.analyze'

    return {
      inject: ['contextMenus', 'locale', 'remote', 'remote.commands', 'slots', 'uiWorkspace'],
      apply(ctx) {
        ctx.effect(
          () => ctx.locale.register(NS, { en: EN, es: ES }),
          'aisecbox-sonarqube-community: client dictionaries',
        )

        // The popup renders action icons through a keyed slot: the action only
        // carries `icon.key`, so the glyph component must be registered here.
        ctx.effect(
          () => ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({
            name: 'contextMenu.icon',
            key: ICON_KEY,
          }, AnalyzeIcon)),
          'aisecbox-sonarqube-community: analysis icon',
        )

        /**
         * Admit the analysis brief on one conversation through the shared Host command.
         * @param {string} sessionId - conversation the analysis runs in.
         * @returns {Promise<void>} rejects with a user-readable reason on failure.
         */
        async function analyze(sessionId) {
          const commands = ctx.remote === undefined ? undefined : ctx.remote.commands
          if (commands === undefined || typeof commands.execute !== 'function') {
            throw new Error('the Remote commands service is not mounted in this page')
          }
          const execution = await commands.execute(sessionId, COMMAND_LINE, [])
          if (execution === undefined) {
            throw new Error('the /sonarqube-analyze command is not registered in this profile')
          }
          const result = execution.result
          if (result !== undefined && result.kind === 'error') {
            throw new Error(typeof result.text === 'string' && result.text.length > 0 ? result.text : 'the command refused to start')
          }
        }

        ctx.effect(() => ctx.contextMenus.register({
          id: 'aisecbox-sonarqube.analyze-session',
          target: 'session',
          order: 480,
          resolve: ({ sessionId }) => [{
            id: 'analyze',
            label: ctx.locale.bind(NS)('menu.analyze'),
            icon: { key: ICON_KEY },
            separatorBefore: true,
            failureLabel: ctx.locale.bind(NS)('failed'),
            run: async () => {
              // Navigation is courtesy: a refused reveal (an archived row, a
              // superseded navigation) must not cancel the admitted analysis.
              try {
                ctx.uiWorkspace.openSession(sessionId)
              } catch {
                // Keep going; the command still reports its own outcome.
              }
              await analyze(sessionId)
            },
          }],
        }), 'aisecbox-sonarqube-community: conversation analysis action')

        ctx.effect(() => ctx.contextMenus.register({
          id: 'aisecbox-sonarqube.analyze-workspace',
          target: 'workspace',
          order: 200,
          resolve: ({ workspaceId }) => [{
            id: 'analyze',
            label: ctx.locale.bind(NS)('menu.analyze'),
            icon: { key: ICON_KEY },
            separatorBefore: true,
            failureLabel: ctx.locale.bind(NS)('failed'),
            run: async () => {
              const sessionId = await ctx.uiWorkspace.connectWorkspace(workspaceId)
              try {
                ctx.uiWorkspace.openSession(sessionId)
              } catch {
                // The blank conversation exists; the analysis can still proceed.
              }
              await analyze(sessionId)
            },
          }],
        }), 'aisecbox-sonarqube-community: workspace analysis action')
      },
    }
  },
})
