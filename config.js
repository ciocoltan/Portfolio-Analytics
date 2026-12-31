// Portfolio Analytics - API Configuration
// Auto-detects environment: uses current origin in production, localhost in dev
(function() {
    const isLocalhost = ['localhost', '127.0.0.1'].includes(window.location.hostname);
    const port = window.location.port || (window.location.protocol === 'https:' ? '443' : '80');

    if (isLocalhost) {
        window.API_BASE = 'http://localhost:' + (port || '3001') + '/api';
    } else {
        window.API_BASE = window.location.origin + '/api';
    }
})();
