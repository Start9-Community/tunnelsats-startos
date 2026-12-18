import { IMPOSSIBLE, VersionInfo } from '@start9labs/start-sdk'

export const current = VersionInfo.of({
  version: '1.0.0:3',
  releaseNotes: {
    en_US:
      'Update for StartOS 0.4.3 and current LND, Core Lightning, Eclair and Tor releases. Keep Tor-routed NWC connections dialing the OS bridge IP, limit Pay Invoice task prefills to the invoice, and always show IPv6 verification steps.',
    es_ES:
      'Actualización para StartOS 0.4.3 y las versiones actuales de LND, Core Lightning, Eclair y Tor. Mantiene las conexiones NWC a través de Tor usando la IP puente del sistema, limita el autorrelleno de Pagar factura a la factura y muestra siempre los pasos de verificación IPv6.',
    de_DE:
      'Aktualisierung für StartOS 0.4.3 sowie aktuelle LND-, Core-Lightning-, Eclair- und Tor-Versionen. Tor-geroutete NWC-Verbindungen nutzen weiterhin die OS-Bridge-IP, Rechnung-bezahlen-Aufgaben füllen nur die Rechnung vorab aus und die IPv6-Prüfschritte werden immer angezeigt.',
    pl_PL:
      'Aktualizacja dla StartOS 0.4.3 oraz bieżących wydań LND, Core Lightning, Eclair i Tor. Połączenia NWC przez Tor nadal łączą się z adresem IP mostka systemu, zadania opłacenia faktury wypełniają wyłącznie fakturę, a kroki weryfikacji IPv6 są zawsze wyświetlane.',
    fr_FR:
      'Mise à jour pour StartOS 0.4.3 et les versions actuelles de LND, Core Lightning, Eclair et Tor. Les connexions NWC via Tor utilisent toujours l’adresse IP du pont système, les tâches Payer une facture ne préremplissent que la facture et les étapes de vérification IPv6 sont toujours affichées.',
  },
  migrations: {
    up: async ({ effects }) => {},
    down: IMPOSSIBLE,
  },
})
