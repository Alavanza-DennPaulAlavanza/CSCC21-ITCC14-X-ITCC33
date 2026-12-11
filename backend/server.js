require('./shared/supabase'); // Loads the project-root .env and validates Supabase configuration.

const express = require('express');
const cors = require('cors');
const { supabaseAdmin } = require('./shared/supabase');
const { corsOptions } = require('./shared/serverConfig');

const app = express();
const PORT = Number(process.env.PORT || 3000);

// Optional local request diagnostics; never log request bodies, query strings, tokens or headers.
if (process.env.ACS_REQUEST_LOG === '1') app.use((req, res, next) => {
    const start = Date.now();
    const method = req.method;
    const path = req.path;
    res.on('finish', () => console.log(`[ACS] ${method} ${path} ${res.statusCode} - ${Date.now()-start}ms`));
    next();
});
app.use(cors({
    origin: [
        'http://localhost:5500',
        'http://127.0.0.1:5500',
        'http://localhost:3000',
        'https://alavanzacommercialspace.netlify.app'
    ],
    credentials: true
}));
app.use((req,res,next)=>{if(req.path.startsWith('/api/'))res.set('Cache-Control','no-store');next();});
app.use(express.json({ limit: '1mb' }));

app.get('/', (req, res) => res.json({
    success: true,
    service: 'acs-api',
    message: 'Alavanza Commercial Space API is running.',
    version: '4.5.4',
    modules: ['auth-users', 'services', 'orders', 'inventory-customers', 'analytics-audit']
}));

app.get('/health', async (req, res) => {
    try {
        const { error } = await supabaseAdmin.from('profiles').select('id').limit(1);
        if (error) throw error;
        const { data: contract, error: contractError } = await supabaseAdmin.rpc('acs_contract_health');
        if (contractError || contract?.version !== '4.5' || contract?.ready !== true) {
            return res.status(503).json({ success: false, service: 'acs-api', status: 'degraded', database: 'connected', contract: 'migration_required_or_inconsistent', message: 'Run the coordinated database setup in START_HERE.md.' });
        }
        return res.json({
            success: true,
            service: 'acs-api',
            status: 'healthy',
            database: 'connected',
            contract: '4.5',
            app_version: '4.5.4',
            modules: {
                auth_users: '/health/auth-users',
                services: '/health/services',
                orders: '/health/orders',
                inventory: '/health/inventory',
                analytics: '/health/analytics',
            }
        });
    } catch (error) {
        console.error('Central health check failed:', error.message);
        return res.status(503).json({
            success: false,
            service: 'acs-api',
            status: 'degraded',
            database: 'unavailable'
        });
    }
});

// Each module keeps its existing /api routes and middleware.
// The module apps no longer listen on their own ports.
app.use(require('./auth-users-api/server'));
app.use(require('./services-pricing-api/server'));
app.use(require('./orders-fulfillment-api/server'));
app.use(require('./inventory-customer-api/server'));
app.use(require('./analytics-audit-api/server'));
// Chat is outside the MasterFile scope; no chat module or chat_messages table is used.

app.use((req, res) => res.status(404).json({
    success: false,
    message: `Route not found: ${req.method} ${req.originalUrl}`
}));

app.use((err, req, res, next) => {
    console.error('Central ACS API error:', err.message);
    if (err.message === 'Origin is not allowed by CORS.') return res.status(403).json({ success: false, message: err.message });
    if (err.type === 'entity.too.large') return res.status(413).json({success:false,message:'Request body exceeds the 1 MB limit.'});
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
        return res.status(400).json({ success: false, message: 'Request body contains invalid JSON.' });
    }
    return res.status(500).json({ success: false, message: 'An unexpected server error occurred.' });
});

if (require.main === module) {
    app.listen(PORT, () => console.log(`ACS API running at http://localhost:${PORT}`));
}

module.exports = app;
