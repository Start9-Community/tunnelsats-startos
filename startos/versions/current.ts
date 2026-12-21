import { IMPOSSIBLE, VersionInfo } from '@start9labs/start-sdk'

export const current = VersionInfo.of({
  version: '1.0.0:3',
  releaseNotes: {
    en_US:
      'Requires StartOS 0.4.3. Fixes VPN handoff on fresh multi-node installs and when switching Lightning nodes. Pay Invoice tasks work with the current LND, Core Lightning and Eclair releases. `verify.sh` always shows the IPv6 checks.',
    es_ES:
      'Requiere StartOS 0.4.3. Corrige el traspaso de VPN en instalaciones nuevas con varios nodos y al cambiar de nodo Lightning. Las tareas de pago de facturas funcionan con las versiones actuales de LND, Core Lightning y Eclair. `verify.sh` siempre muestra las comprobaciones de IPv6.',
    de_DE:
      'Erfordert StartOS 0.4.3. Behebt die VPN-Übergabe bei Neuinstallationen mit mehreren Nodes und beim Wechsel des Lightning-Nodes. Aufgaben zum Bezahlen von Rechnungen funktionieren mit den aktuellen Versionen von LND, Core Lightning und Eclair. `verify.sh` zeigt die IPv6-Prüfschritte immer an.',
    pl_PL:
      'Wymaga StartOS 0.4.3. Naprawia przekazywanie VPN przy nowych instalacjach z wieloma węzłami oraz przy zmianie węzła Lightning. Zadania opłacania faktur działają z aktualnymi wersjami LND, Core Lightning i Eclair. `verify.sh` zawsze wyświetla kroki weryfikacji IPv6.',
    fr_FR:
      'Nécessite StartOS 0.4.3. Corrige le transfert VPN lors des nouvelles installations multi-nœuds et du changement de nœud Lightning. Les tâches de paiement de factures fonctionnent avec les versions actuelles de LND, Core Lightning et Eclair. `verify.sh` affiche toujours les vérifications IPv6.',
  },
  migrations: {
    up: async ({ effects }) => {},
    down: IMPOSSIBLE,
  },
})
