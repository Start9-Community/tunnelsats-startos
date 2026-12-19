import { IMPOSSIBLE, VersionInfo } from '@start9labs/start-sdk'

export const current = VersionInfo.of({
  version: '1.0.0:3',
  releaseNotes: {
    en_US:
      'Pay Invoice tasks work with current LND, Core Lightning and Eclair releases. `verify.sh` always shows the IPv6 checks.',
    es_ES:
      'Las tareas de pago de facturas funcionan con las versiones actuales de LND, Core Lightning y Eclair. `verify.sh` siempre muestra las comprobaciones de IPv6.',
    de_DE:
      'Aufgaben zum Bezahlen von Rechnungen funktionieren mit aktuellen Versionen von LND, Core Lightning und Eclair. `verify.sh` zeigt die IPv6-Prüfschritte immer an.',
    pl_PL:
      'Zadania opłacania faktur działają z aktualnymi wersjami LND, Core Lightning i Eclair. `verify.sh` zawsze wyświetla kroki weryfikacji IPv6.',
    fr_FR:
      'Les tâches de paiement de factures fonctionnent avec les versions actuelles de LND, Core Lightning et Eclair. `verify.sh` affiche toujours les vérifications IPv6.',
  },
  migrations: {
    up: async ({ effects }) => {},
    down: IMPOSSIBLE,
  },
})
