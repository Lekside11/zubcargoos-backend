const express = require('express');
const cors = require('cors');
const fetch = require('node-fetch');
const { createClient } = require('@supabase/supabase-js');
const Stripe = require('stripe');

const app = express();
const PORT = process.env.PORT || 3000;

// ── ENV VARS (set these in Render dashboard) ──
const SUPABASE_URL    = process.env.SUPABASE_URL;
const SUPABASE_KEY    = process.env.SUPABASE_SERVICE_KEY; // service role key
const STRIPE_SECRET   = process.env.STRIPE_SECRET_KEY;
const STRIPE_WEBHOOK  = process.env.STRIPE_WEBHOOK_SECRET;
const PRICE_ID        = process.env.STRIPE_PRICE_ID;      // one-time price ID from Stripe dashboard
const APP_URL         = process.env.APP_URL || 'https://zubcargoos.netlify.app';

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
const stripe   = new Stripe(STRIPE_SECRET);
const TM_BASE  = 'https://rest.textmagic.com/api/v2';

app.use(cors({ origin: '*' }));
app.use((req, res, next) => {
  if (req.originalUrl === '/webhook') return next(); // raw body for Stripe
  express.json()(req, res, next);
});

// ── HEALTH ──
app.get('/ping', (req, res) => res.json({ ping: 'pong' }));

// ── MIDDLEWARE: verify Supabase JWT ──
async function requireAuth(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'No token' });
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data.user) return res.status(401).json({ error: 'Invalid token' });
  req.user = data.user;
  next();
}

// ── MIDDLEWARE: verify paid ──
async function requirePaid(req, res, next) {
  const { data } = await supabase
    .from('profiles')
    .select('paid')
    .eq('id', req.user.id)
    .single();
  if (!data?.paid) return res.status(403).json({ error: 'Payment required' });
  next();
}

// ── TEXTMAGIC: test connection ──
app.post('/tm/ping', requireAuth, requirePaid, async (req, res) => {
  const { tm_user, tm_key } = req.body;
  try {
    const r = await fetch(`${TM_BASE}/ping`, {
      headers: { 'X-TM-Username': tm_user, 'X-TM-Key': tm_key }
    });
    const d = await r.json();
    res.json(d);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── TEXTMAGIC: send SMS ──
app.post('/tm/send', requireAuth, requirePaid, async (req, res) => {
  let { phone, message, tm_user, tm_key } = req.body;
  if (!phone || !message || !tm_user || !tm_key)
    return res.status(400).json({ error: 'Missing required fields' });

  phone = phone.replace(/\D/g, '');
  if (phone.length === 10) phone = '1' + phone;
  if (phone.startsWith('0') && phone.length === 11) phone = '234' + phone.slice(1);

  console.log(`[${req.user.id}] Sending SMS to +${phone}`);
  try {
    const body = new URLSearchParams({ text: message, phones: phone });
    const r = await fetch(`${TM_BASE}/messages`, {
      method: 'POST',
      headers: { 'X-TM-Username': tm_user, 'X-TM-Key': tm_key, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString()
    });
    const data = await r.json();
    console.log(`[${req.user.id}] TM response:`, JSON.stringify(data));
    if (r.ok && (data.id || data.session_id || data.resources))
      res.json({ success: true });
    else
      res.status(r.status).json({ success: false, error: data.message || JSON.stringify(data) });
  } catch(e) { res.status(500).json({ success: false, error: e.message }); }
});

// ── STRIPE: create checkout session ──
app.post('/stripe/checkout', requireAuth, async (req, res) => {
  const { email } = req.body;
  try {
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      mode: 'payment',
      customer_email: email,
      line_items: [{ price: PRICE_ID, quantity: 1 }],
      success_url: `${APP_URL}/login.html?payment=success`,
      cancel_url:  `${APP_URL}/pricing.html?payment=cancelled`,
      metadata: { user_id: req.user.id }
    });
    res.json({ url: session.url });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── STRIPE: webhook (mark user as paid) ──
app.post('/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], STRIPE_WEBHOOK);
  } catch(e) { return res.status(400).json({ error: e.message }); }

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    const userId  = session.metadata?.user_id;
    if (userId) {
      await supabase.from('profiles').upsert({ id: userId, paid: true, paid_at: new Date().toISOString() });
      console.log(`User ${userId} marked as paid`);
    }
  }
  res.json({ received: true });
});

// ── PROFILE: get ──
app.get('/profile', requireAuth, async (req, res) => {
  const { data } = await supabase.from('profiles').select('*').eq('id', req.user.id).single();
  res.json(data || {});
});

// ── PROFILE: save settings ──
app.post('/profile/settings', requireAuth, requirePaid, async (req, res) => {
  const { settings } = req.body;
  await supabase.from('profiles').upsert({ id: req.user.id, settings, updated_at: new Date().toISOString() });
  res.json({ success: true });
});

app.listen(PORT, () => console.log(`ZubCargoOS backend running on port ${PORT}`));
