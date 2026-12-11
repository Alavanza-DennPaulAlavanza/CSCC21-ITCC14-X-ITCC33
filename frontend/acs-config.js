// Public browser configuration. Never put a Supabase service key here.
const isLocalhost = ['localhost', '127.0.0.1'].includes(window.location.hostname);
window.ACS_API_BASE = window.ACS_API_BASE || (isLocalhost ? 'http://localhost:3000' : 'https://alavanza-commercial-space.onrender.com');

// ACS public support widget supplied by the team.
window.ACS_TAWK_EMBED_URL = window.ACS_TAWK_EMBED_URL || 'https://embed.tawk.to/6b005d7b5b55603c92176e21/1k7smqav7';