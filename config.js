// Deploy-time configuration.
// The GitHub Pages workflow replaces __GOOGLE_CLIENT_ID__ with the
// GOOGLE_CLIENT_ID repository variable. For local testing you can paste
// your client ID here, or into the app's Settings panel.
window.MENTAT_CONFIG = {
  googleClientId: "__GOOGLE_CLIENT_ID__",
  // Movie showtimes lookup (see README): a small proxy that holds the SerpApi key.
  showtimesApi: "https://aswartzell.net/api/mentat.php",
  // Plan status (cancelled or not): see README.
  statusApi: "https://aswartzell.net/api/mentat-status.php",
  // Short invite and reply links: see README.
  linkApi: "https://aswartzell.net/api/mentat-link.php",
  // Set to Mentat's new address to make this copy forward there, saved data and all (see README).
  // On mentat.lentil.red, config.php serves this file with the helpers on the same site instead.
  moveTo: "https://mentat.lentil.red/",
};
