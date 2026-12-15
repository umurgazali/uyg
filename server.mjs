
import { createServer } from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import net from 'node:net';
import tls from 'node:tls';
import { createInterface } from 'node:readline';
import { lookup } from 'node:dns/promises';
import { gzip as gzipCallback, brotliCompress as brotliCallback, constants as zlibConstants } from 'node:zlib';
import { AsyncLocalStorage } from 'node:async_hooks';
import pino from 'pino';
import './src/server/config/env.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.DATA_DIR || path.join(root, 'data');
const deploymentMode = process.env.DEPLOYMENT_MODE || 'platform';
const tenantMode = deploymentMode === 'tenant';
const configuredCompanyName = String(process.env.COMPANY_NAME || '').trim();
const defaultTenantId = 'company-default';
const platformFile = path.join(dataDir, 'platform.json');
const stateFileFor = tenantId => tenantId === defaultTenantId ? path.join(dataDir, 'state.json') : path.join(dataDir, 'companies', `${tenantId}.json`);
const port = Number(process.env.API_PORT || (process.env.NODE_ENV === 'production' ? process.env.PORT : null) || 3002);
const scryptAsync = promisify(scrypt);
const sessionSecret = process.env.SESSION_SECRET || 'local-only-prefabrikos-session-secret-change-for-production';
const secretKey = createHash('sha256').update(sessionSecret).digest();
if (process.env.NODE_ENV === 'production' && (!process.env.ADMIN_PASSWORD || !process.env.PURCHASING_PASSWORD || !process.env.SUPERADMIN_PASSWORD || !process.env.SESSION_SECRET)) throw new Error('Üretim ortamında ADMIN_PASSWORD, PURCHASING_PASSWORD, SUPERADMIN_PASSWORD ve SESSION_SECRET tanımlanmalıdır.');
let platform = { companies: [], users: [] };
let users = [];
const companies = () => platform.companies;
const MODULES = [
  { id:'dashboard',name:'Genel Bakış' },{ id:'crm',name:'CRM & Müşteriler' },{ id:'quotes',name:'Teklifler' },{ id:'orders',name:'Siparişler' },{ id:'production',name:'Üretim Takibi' },{ id:'stock',name:'Stok & Depo' },{ id:'shipping',name:'Sevkiyat' },{ id:'material-orders',name:'Malzeme Siparişleri' },{ id:'material-requests',name:'Malzeme Talepleri' },{ id:'material-prices',name:'Malzeme Fiyat Listesi' },{ id:'finance',name:'Ön Muhasebe' },{ id:'workflow',name:'Bildirimler ve İş Akışı' },{ id:'service',name:'Teknik Servis' },{ id:'reports',name:'Raporlar' },{ id:'ai',name:'AI Asistanı' },{ id:'mobile',name:'Mobil Uygulama' },
];
const ALL_MODULE_IDS=MODULES.map(x=>x.id);
const ROLE_TEMPLATES=[
  ['company_owner','Firma Sahibi','manager',ALL_MODULE_IDS],['company_manager','Firma Yöneticisi','manager',ALL_MODULE_IDS],
  ['sales_manager','Satış Müdürü','employee',['dashboard','crm','quotes','orders','workflow','reports']],['sales_rep','Satış Temsilcisi','employee',['dashboard','crm','quotes','orders']],
  ['accounting_manager','Muhasebe Müdürü','employee',['dashboard','finance','orders','reports']],['accounting_staff','Muhasebe Personeli','employee',['dashboard','finance','orders']],['cost_specialist','Maliyet Uzmanı','employee',['dashboard','orders','stock','finance','reports']],
  ['technical_manager','Teknik Ofis Müdürü','employee',['dashboard','orders','production','stock','workflow','material-requests']],['technical_staff','Teknik Ofis Personeli','employee',['dashboard','orders','production','stock','material-requests']],
  ['purchasing_manager','Satınalma Müdürü','purchasing',['dashboard','material-orders','material-prices','stock','orders','workflow']],['purchasing_staff','Satınalma Personeli','purchasing',['dashboard','material-orders','material-prices','stock','orders']],
  ['warehouse_manager','Depo Sorumlusu','employee',['dashboard','stock','material-orders','orders']],['warehouse_staff','Depo Personeli','employee',['dashboard','stock','orders']],
  ['production_manager','Üretim Müdürü','employee',['dashboard','production','stock','orders','workflow','reports']],['production_planner','Üretim Planlama Personeli','employee',['dashboard','production','stock','orders']],['production_lead','Üretim Sorumlusu','employee',['dashboard','production','stock','orders']],['production_staff','Üretim Personeli','employee',['dashboard','production','stock']],
  ['quality_lead','Kalite Kontrol Sorumlusu','employee',['dashboard','production','orders']],['quality_staff','Kalite Kontrol Personeli','employee',['dashboard','production','orders']],['shipping_lead','Sevkiyat Sorumlusu','employee',['dashboard','shipping','orders','stock']],['shipping_staff','Sevkiyat Personeli','employee',['dashboard','shipping','orders']],['assembly_coordinator','Montaj Koordinatörü','employee',['dashboard','orders','shipping','stock']],['assembly_staff','Montaj Personeli','employee',['dashboard','orders','shipping']],['auditor','Denetçi/Raporlama Kullanıcısı','employee',['dashboard','reports']],
];
const ROLE_MAP=new Map(ROLE_TEMPLATES.map(([id,name,systemRole,modules])=>[id,{id,name,systemRole,modules}]));
const DEFAULT_SUBSCRIPTION=()=>({planName:'Özel',status:'active',startsAt:new Date().toISOString().slice(0,10),endsAt:'',modules:[...ALL_MODULE_IDS],updatedAt:new Date().toISOString()});
function userModules(user){if(user.role==='manager')return ALL_MODULE_IDS;if(user.role==='purchasing'&&(!user.roles||!user.roles.length))return ['dashboard','stock','material-orders','material-prices','finance'];const roles=(user.roles||[]).map(id=>ROLE_MAP.get(id)).filter(Boolean);return [...new Set(roles.flatMap(x=>x.modules))];}
function subscriptionAllows(company,module){const sub=company?.subscription||DEFAULT_SUBSCRIPTION();const today=new Date().toISOString().slice(0,10);if(!['active','trial','grace'].includes(sub.status)||sub.startsAt&&sub.startsAt>today||sub.endsAt&&sub.endsAt<today)return false;return !module||(sub.modules||[]).includes(module)||(module==='material-requests'&&(sub.modules||[]).includes('material-orders'));}
function pathModule(pathname){if(pathname.startsWith('/api/accounting'))return 'finance';if(pathname.startsWith('/api/stock'))return 'stock';if(pathname.startsWith('/api/material-price'))return 'material-prices';if(pathname.startsWith('/api/material'))return 'material-orders';if(pathname.startsWith('/api/orders'))return 'orders';if(pathname.startsWith('/api/quotes'))return 'quotes';if(pathname.startsWith('/api/crm'))return 'crm';if(pathname.startsWith('/api/workflow')||pathname.startsWith('/api/handoffs')||pathname.startsWith('/api/sla')||pathname.startsWith('/api/email'))return 'workflow';return '';}
async function makeUser({ username, name, role, roles = [], tenantId = null, password, id = randomUUID() }) {
  const salt = randomBytes(16); const passwordHash = Buffer.from(await scryptAsync(password, salt, 64));
  return { id, username, name, role, roles, tenantId, active: true, salt: salt.toString('base64'), passwordHash: passwordHash.toString('base64'), createdAt: new Date().toISOString() };
}
async function savePlatform() {
  await fs.mkdir(dataDir, { recursive: true }); const temp = `${platformFile}.${randomUUID()}.tmp`;
  await fs.writeFile(temp, JSON.stringify(platform, null, 2)); await fs.rename(temp, platformFile); users = platform.users;
}
async function initializePlatform() {
  await fs.mkdir(dataDir, { recursive: true });
  try {
    platform = JSON.parse(await fs.readFile(platformFile, 'utf8')); users = platform.users || []; let migrated=false;
    if (tenantMode) {
      const localAdmins=users.filter(user=>user.role==='superadmin');
      if ((platform.companies || []).length !== 1 || localAdmins.length!==1 || localAdmins[0].tenantId!==defaultTenantId || localAdmins[0].roles?.includes('superadmin')) throw new Error('Bu veri klasörü ayrı firma kurulumuyla uyumlu değil. Firma sunucusu için boş ve firmaya özel DATA_DIR kullanın.');
      const company = platform.companies[0];
      if (company.id !== defaultTenantId) throw new Error('Firma sunucusu ayarları mevcut firma kimliğiyle uyuşmuyor.');
      if (company.name !== configuredCompanyName) { company.name = configuredCompanyName; migrated = true; }
    }
    for(const company of platform.companies||[])if(!company.subscription){company.subscription=DEFAULT_SUBSCRIPTION();migrated=true;}
    for(const user of users)if(user.tenantId&&!Array.isArray(user.roles)){user.roles=[user.role==='manager'?'company_manager':user.role==='purchasing'?'purchasing_staff':'sales_rep'];migrated=true;}
    if(migrated)await savePlatform();
  }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const bootstrapSecrets=['ADMIN_PASSWORD','PURCHASING_PASSWORD','SUPERADMIN_PASSWORD'].filter(key=>!process.env[key]);
    if(bootstrapSecrets.length)throw new Error(`İlk kurulum için ${bootstrapSecrets.join(', ')} ortam değişkenlerini ayarlayın; .env.example dosyasını örnek alın.`);
    const initialUsers = [
      makeUser({ id: 'u-admin', username: process.env.ADMIN_USERNAME || 'yonetici', name: process.env.ADMIN_NAME || (tenantMode ? 'Firma Yöneticisi' : 'Emre Aydın'), role: 'manager', tenantId: defaultTenantId, password: process.env.ADMIN_PASSWORD }),
      makeUser({ id: 'u-purchase', username: process.env.PURCHASING_USERNAME || 'satinalma', name: process.env.PURCHASING_NAME || 'Satın Alma Kullanıcısı', role: 'purchasing', tenantId: defaultTenantId, password: process.env.PURCHASING_PASSWORD }),
    ];
    initialUsers.push(makeUser({ id: 'u-superadmin', username: process.env.SUPERADMIN_USERNAME || 'superadmin', name: process.env.SUPERADMIN_NAME || (tenantMode ? 'Firma Yetkilisi' : 'Platform Yöneticisi'), role: 'superadmin', tenantId: tenantMode ? defaultTenantId : null, password: process.env.SUPERADMIN_PASSWORD }));
    platform = {
      companies: [{ id: defaultTenantId, name: tenantMode ? configuredCompanyName : 'Marmara Yapı Sistemleri', active: true, subscription: DEFAULT_SUBSCRIPTION(), createdAt: new Date().toISOString() }],
      users: await Promise.all(initialUsers),
    };
    await savePlatform();
  }
}
await initializePlatform();
const loginAttempts = new Map();
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 8;
const requestLimits = new Map();
function normalizedIp(address) { return String(address || 'unknown').toLowerCase().replace(/^::ffff:/, '').replace(/^\[|\]$/g, ''); }
function isTrustedProxy(address) {
  const ip=normalizedIp(address); const entries=String(process.env.TRUST_PROXY||'').split(',').map(x=>x.trim()).filter(Boolean);
  return entries.some(entry=>{
    const [network,bitsText]=entry.split('/'); const base=normalizedIp(network);
    if(!bitsText)return ip===base;
    if(!net.isIPv4(ip)||!net.isIPv4(base))return false;
    const bits=Number(bitsText);if(!Number.isInteger(bits)||bits<0||bits>32)return false;
    const toInt=value=>value.split('.').reduce((n,part)=>(n<<8)+Number(part),0)>>>0;
    const mask=bits===0?0:(0xffffffff<<(32-bits))>>>0;
    return (toInt(ip)&mask)===(toInt(base)&mask);
  });
}
function clientIp(req) {
  const peer=normalizedIp(req.socket.remoteAddress); if(!isTrustedProxy(peer))return peer;
  const forwarded=String(req.headers['x-forwarded-for']||'').split(',').map(normalizedIp).filter(Boolean);
  let candidate=peer;
  for(let index=forwarded.length-1;index>=0;index--){if(!isTrustedProxy(candidate))return candidate;candidate=forwarded[index];}
  return candidate;
}
function allowRequest(req, key, limit, windowMs) {
  const now=Date.now(), id=`${clientIp(req)}|${key}`; let item=requestLimits.get(id);
  if(!item||now-item.startedAt>=windowMs){item={startedAt:now,count:0};requestLimits.set(id,item);}
  item.count++;
  if(requestLimits.size>10000)for(const [entry,value] of requestLimits)if(now-value.startedAt>=windowMs)requestLimits.delete(entry);
  return item.count<=limit;
}
let writeQueue = Promise.resolve();
const tenantWriteQueues = new Map();
const stateCache = new Map();
const requestContext = new AsyncLocalStorage();
const seed = {
  leads: [
    { id: 'l1', name: 'Arven Yapı', contact: 'Mert Özdemir', phone: '0532 418 27 90', source: 'Web sitesi', product: 'Yaşam konteyneri', owner: 'EA', stage: 'Teklif verildi', value: 1850000, time: '10:42', color: 'blue' },
    { id: 'l2', name: 'Kuzey İnşaat', contact: 'Selin Yılmaz', phone: '0544 210 66 13', source: 'Referans', product: 'Prefabrik ofis', owner: 'BK', stage: 'İlk görüşme', value: 960000, time: '09:18', color: 'orange' },
    { id: 'l3', name: 'Mavi Vadi Turizm', contact: 'Cem Aksoy', phone: '0505 733 19 02', source: 'Fuar', product: 'Glamping üniteleri', owner: 'EA', stage: 'Takip ediliyor', value: 3240000, time: 'Dün', color: 'green' },
    { id: 'l4', name: 'Doğa Koleji', contact: 'Ayşe Demir', phone: '0538 615 42 08', source: 'Telefon', product: 'Yemekhane binası', owner: 'SY', stage: 'Yeni kayıt', value: 2120000, time: 'Dün', color: 'purple' },
    { id: 'l5', name: 'Kent Peyzaj', contact: 'Onur Kaya', phone: '0551 902 31 47', source: 'WhatsApp', product: 'Güvenlik kabini', owner: 'BK', stage: 'İhtiyaç analizi', value: 420000, time: '11 Ara', color: 'teal' },
  ],
  quotes: [
    { id: 'q1', number: 'TKL-2026-084', customer: 'Arven Yapı', product: '24 m² Yaşam Konteyneri', amount: 1850000, status: 'Onay bekliyor', owner: 'Emre Aydın', date: '14 Ara 2026', color: 'blue' },
    { id: 'q2', number: 'TKL-2026-083', customer: 'Kuzey İnşaat', product: 'Prefabrik Şantiye Ofisi', amount: 960000, status: 'Taslak', owner: 'Burak Koç', date: '13 Ara 2026', color: 'orange' },
    { id: 'q3', number: 'TKL-2026-081', customer: 'Mavi Vadi Turizm', product: 'Glamping Ünite, 6 adet', amount: 3240000, status: 'Gönderildi', owner: 'Emre Aydın', date: '12 Ara 2026', color: 'green' },
    { id: 'q4', number: 'TKL-2026-079', customer: 'Doğa Koleji', product: 'Yemekhane ve sosyal alan', amount: 2120000, status: 'Revizyon istendi', owner: 'Selin Yıldız', date: '11 Ara 2026', color: 'purple' },
  ],
  orders: [
    { id: 'o1', number: 'SIP-2026-126', customer: 'Yakamoz Otelcilik', product: '12 adet konaklama ünitesi', amount: 4860000, type: 'M', stage: 'Üretimde', progress: 68, due: '28 Ara 2026', owner: 'Emre Aydın', color: 'green' },
    { id: 'o2', number: 'SIP-2026-125', customer: 'Atlas Enerji A.Ş.', product: 'Güvenlik ve kontrol kabini', amount: 735000, type: 'F', stage: 'Teknik ofis', progress: 34, due: '02 Oca 2027', owner: 'Burak Koç', color: 'blue' },
    { id: 'o3', number: 'SIP-2026-124', customer: 'Kuzey İnşaat', product: 'Şantiye yaşam alanı', amount: 2180000, type: 'F', stage: 'Satınalma', progress: 48, due: '05 Oca 2027', owner: 'Selin Yıldız', color: 'orange' },
    { id: 'o4', number: 'SIP-2026-122', customer: 'Mavi Vadi Turizm', product: 'Glamping üniteleri, 6 adet', amount: 3240000, type: 'M', stage: 'Kalite kontrol', progress: 88, due: '24 Ara 2026', owner: 'Emre Aydın', color: 'purple' },
    { id: 'o5', number: 'SIP-2026-120', customer: 'Ege Tarım Koop.', product: 'Modüler ofis, 2 adet', amount: 1180000, type: 'T', stage: 'Sevkiyata hazır', progress: 94, due: '18 Ara 2026', owner: 'Burak Koç', color: 'teal' },
  ],
  tasks: [
    { id: 't1', title: 'Arven Yapı teklifini takip et', customer: 'Mert Özdemir · Arven Yapı', due: '10:30', kind: 'Arama', done: false, initials: 'EA', color: 'blue' },
    { id: 't2', title: 'Teknik çizimleri müşteriye gönder', customer: 'Yakamoz Otelcilik', due: '11:45', kind: 'Belge', done: false, initials: 'SY', color: 'orange' },
    { id: 't3', title: 'Kuzey İnşaat keşif randevusu', customer: 'Selin Yılmaz · Kuzey İnşaat', due: '14:00', kind: 'Ziyaret', done: false, initials: 'BK', color: 'green' },
    { id: 't4', title: 'Ödeme planını teyit et', customer: 'Atlas Enerji A.Ş.', due: 'Dün', kind: 'Gecikti', done: false, initials: 'EA', color: 'red' },
  ],
  activity: [
    { id: 'a1', title: 'Teklif gönderildi', detail: 'TKL-2026-084 · Arven Yapı', time: '12 dk önce', initials: 'EA', color: 'blue' },
    { id: 'a2', title: 'Üretim aşaması güncellendi', detail: 'SIP-2026-126 · Yakamoz Otelcilik', time: '38 dk önce', initials: 'MK', color: 'green' },
    { id: 'a3', title: 'Yeni müşteri adayı eklendi', detail: 'Doğa Koleji · Web sitesi', time: '1 saat önce', initials: 'SY', color: 'orange' },
  ],
  departments: [
    { id: 'sales', name: 'Satış', managerUserId: '' }, { id: 'technical', name: 'Teknik Ofis', managerUserId: '' },
    { id: 'purchasing', name: 'Satın Alma', managerUserId: '' }, { id: 'production', name: 'Üretim', managerUserId: '' },
    { id: 'quality', name: 'Kalite Kontrol', managerUserId: '' }, { id: 'shipping', name: 'Sevkiyat', managerUserId: '' },
    { id: 'finance', name: 'Finans', managerUserId: '' }, { id: 'costcontrol', name: 'Maliyet Kontrolü', managerUserId: '' },
    { id: 'warehouse', name: 'Depo', managerUserId: '' }, { id: 'assembly', name: 'Montaj', managerUserId: '' },
    { id: 'service', name: 'Teknik Servis', managerUserId: '' },
  ],
  handoffs: [], slaPolicies: [], notifications: [], emailQueue: [], emailSettings: {},
  materials: [],
};

const emptyState = { leads: [], quotes: [], orders: [], tasks: [], activity: [], materials: [], materialOrders: [], materialRequests: [], stockMovements: [], stockWarehouses: [{id:'warehouse-main',name:'Merkez Depo',active:true}], stockReservations: [], financeEntries: [], financeAccounts: [], financeDocuments: [], bankStatementRows: [], financeOperations: [], auditLog: [], departments: [...seed.departments], handoffs: [], slaPolicies: [], notifications: [], emailQueue: [], emailSettings: {} };
async function readState(tenantId = defaultTenantId) {
  if (stateCache.has(tenantId)) return structuredClone(stateCache.get(tenantId));
  const stateFile = stateFileFor(tenantId);
    const base = tenantId === defaultTenantId && !tenantMode ? seed : emptyState;
  await fs.mkdir(dataDir, { recursive: true });
  try {
    const stored = JSON.parse(await fs.readFile(stateFile, 'utf8'));
    const departments = (stored.departments || base.departments).map(item => ({ ...item }));
    for (const department of seed.departments) if (!departments.some(item => item.id === department.id)) departments.push({ ...department });
    const result = { ...base, ...stored, stockWarehouses: stored.stockWarehouses || [{id:'warehouse-main',name:'Merkez Depo',active:true}], stockReservations: stored.stockReservations || [], financeAccounts: stored.financeAccounts || [], financeDocuments: stored.financeDocuments || [], bankStatementRows: stored.bankStatementRows || [], financeOperations: stored.financeOperations || [], departments,
      materialOrders: (stored.materialOrders || []).map(o => ({ ...o, items: (o.items || []).map(x => ({ ...x, quantity: Number(x.quantity || 0), unitPrice: Number(x.unitPrice || 0), vatRate: Number(x.vatRate || 0), received: Number(x.received || 0) })) })),
    };
    stateCache.set(tenantId, structuredClone(result));
    return result;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const initial = structuredClone(base);
    await saveState(initial, tenantId); return initial;
  }
}

async function saveState(state, tenantId = defaultTenantId) {
  const stateFile = stateFileFor(tenantId);
  await fs.mkdir(dataDir, { recursive: true });
  await fs.mkdir(path.dirname(stateFile), { recursive: true });
  const tmp = `${stateFile}.${randomUUID()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(state, null, 2));
  await fs.rename(tmp, stateFile);
  stateCache.set(tenantId, structuredClone(state));
}
function withStateLock(fn, tenantId = requestContext.getStore()?.tenantId || 'platform') {
  const queues = tenantId === 'platform' ? null : tenantWriteQueues;
  const previous = queues ? (queues.get(tenantId) || Promise.resolve()) : writeQueue;
  const run = previous.then(fn);
  const queued = run.catch(() => {});
  if (queues) { queues.set(tenantId, queued); queued.finally(() => { if (queues.get(tenantId) === queued) queues.delete(tenantId); }); }
  else writeQueue = queued;
  return run;
}
class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
function parseCookies(header = '') {
  const cookies = {};
  for (const part of String(header).split(';')) {
    const index = part.indexOf('='); if (index <= 0) continue;
    try { cookies[decodeURIComponent(part.slice(0,index).trim())] = decodeURIComponent(part.slice(index+1).trim()); } catch { /* Bozuk çerezi yoksay. */ }
  }
  return cookies;
}
function cookieSecure(req) { if (process.env.COOKIE_SECURE === 'true') return true; if (process.env.COOKIE_SECURE === 'false') return false; return req.headers['x-forwarded-proto']?.split(',')[0]?.trim() === 'https'; }
function signedSession(user) { const payload = Buffer.from(JSON.stringify({ id: user.id, expiresAt: Date.now() + 12 * 60 * 60 * 1000 })).toString('base64url'); const signature = createHmac('sha256', sessionSecret).update(payload).digest('base64url'); return `${payload}.${signature}`; }
function currentUser(req) {
  const [payload, signature] = (parseCookies(req.headers.cookie).prefabrikos_session || '').split('.');
  if (!payload || !signature) return undefined;
  const expected = createHmac('sha256', sessionSecret).update(payload).digest(); const supplied = Buffer.from(signature, 'base64url');
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return undefined;
  try {
    const session = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (session.expiresAt <= Date.now()) return undefined;
    const user = users.find(u => u.id === session.id && u.active !== false);
    if (user?.tenantId && !companies().some(company => company.id === user.tenantId && company.active !== false && subscriptionAllows(company))) return undefined;
    return user;
  } catch { return undefined; }
}
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};
const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: { paths: ['password','*.password','body.password','req.body.password','passwordHash','salt','smtpPassword','smtpPasswordEncrypted','sessionSecret','SESSION_SECRET','cookie','req.headers.cookie','headers.cookie','authorization','set-cookie'], censor: '[Redacted]' },
});
function json(res, status, body, extra = {}) {
  const payload = Buffer.from(JSON.stringify(body));
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...extra };
  const encoding = payload.length >= 1024 ? (res._acceptEncoding?.includes('br') ? 'br' : res._acceptEncoding?.includes('gzip') ? 'gzip' : '') : '';
  if (!encoding) { res.writeHead(status, headers); res.end(payload); return; }
  const compress = encoding === 'br' ? brotliCallback : gzipCallback;
  compress(payload, encoding === 'br' ? { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } } : {}, (error, compressed) => {
    if (error) { res.writeHead(status, headers); res.end(payload); return; }
    res.writeHead(status, { ...headers, 'Content-Encoding': encoding, Vary: 'Accept-Encoding' }); res.end(compressed);
  });
}
async function readBody(req, maxBytes = 2_000_000) {
  const chunks = []; let totalBytes = 0; let tooLarge = false;
  for await (const chunk of req) { totalBytes += chunk.length; if (totalBytes > maxBytes) { tooLarge = true; continue; } chunks.push(chunk); }
  if (tooLarge) throw new HttpError(413, 'İstek boyutu sınırı aşıldı.');
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
  catch { throw new HttpError(400, 'Geçersiz JSON formatı.'); }
}
async function canCompare(password, user) { const a = Buffer.from(await scryptAsync(password, Buffer.from(user.salt, 'base64'), 64)); const expected = Buffer.from(user.passwordHash, 'base64'); return a.length === expected.length && timingSafeEqual(a, expected); }
function validateUser(req, res, roles = ['manager', 'purchasing','employee']) { const user = currentUser(req); if (!user) { json(res, 401, { error: 'Oturum açmanız gerekiyor.' }); return null; } if (!roles.some(role=>role===user.role||(user.roles||[]).includes(role))) { json(res, 403, { error: 'Bu işlem için yetkiniz yok.' }); return null; } const module=pathModule(new URL(req.url||'/', 'http://localhost').pathname);const company=companies().find(x=>x.id===user.tenantId);if(module&&!subscriptionAllows(company,module)){json(res,403,{error:'Bu arayüz firmanızın aboneliğinde etkin değil.'});return null;}const context=requestContext.getStore();if(context)context.tenantId=user.tenantId||'platform';return user; }
function publicUser(user) { const company = companies().find(item => item.id === user.tenantId);const roleIds=user.roles?.length?user.roles:[user.role==='manager'?'company_manager':user.role==='purchasing'?'purchasing_staff':'sales_rep'];const roleNames=roleIds.map(id=>ROLE_MAP.get(id)?.name||id);const entitled=subscriptionAllows(company);const roleModules=userModules({...user,roles:roleIds});const modules=entitled?roleModules.filter(module=>subscriptionAllows(company,module)):[];return { id: user.id, username: user.username, name: user.name, role: user.role, roles:roleIds, roleNames, modules, subscription:company?.subscription||null, tenantId: user.tenantId, companyName: company?.name || '', deploymentMode, email: user.email || '', departmentId: user.departmentId || '', emailNotifications: user.emailNotifications !== false }; }
function scopeStateForUser(state,user){const allowed=new Set(publicUser(user).modules);const scoped={...state};const deny=keys=>keys.forEach(key=>{scoped[key]=[];});if(!allowed.has('crm')&&!allowed.has('reports'))deny(['leads']);if(!allowed.has('quotes')&&!allowed.has('reports'))deny(['quotes']);if(!allowed.has('orders')&&!allowed.has('production')&&!allowed.has('shipping')&&!allowed.has('reports'))deny(['orders']);else if(((user.roles||[]).includes('sales_rep')||(!(user.roles||[]).length&&user.role==='employee'))&&!['manager','purchasing'].includes(user.role))scoped.orders=(state.orders||[]).filter(order=>order.owner===user.name);if(!allowed.has('workflow'))deny(['handoffs','slaPolicies','emailQueue']);if(!allowed.has('stock')&&!allowed.has('material-orders')&&!allowed.has('material-prices'))deny(['materials','materialOrders','stockMovements','stockWarehouses','stockReservations']);else{if(!allowed.has('material-orders'))deny(['materialOrders']);if(!allowed.has('stock'))deny(['stockMovements','stockWarehouses','stockReservations']);}if(!allowed.has('material-requests'))deny(['materialRequests']);if(!allowed.has('finance'))deny(['financeEntries','financeAccounts','financeDocuments','bankStatementRows','financeOperations']);if(!allowed.has('reports')&&user.role==='employee')deny(['auditLog']);return scoped;}
function encryptSecret(value) { if (!value) return ''; const iv=randomBytes(12);const cipher=createCipheriv('aes-256-gcm',secretKey,iv);const encrypted=Buffer.concat([cipher.update(value,'utf8'),cipher.final()]);return `${iv.toString('base64')}.${cipher.getAuthTag().toString('base64')}.${encrypted.toString('base64')}`; }
function decryptSecret(value) { if(!value)return '';const [iv,tag,data]=value.split('.');const decipher=createDecipheriv('aes-256-gcm',secretKey,Buffer.from(iv,'base64'));decipher.setAuthTag(Buffer.from(tag,'base64'));return Buffer.concat([decipher.update(Buffer.from(data,'base64')),decipher.final()]).toString('utf8'); }
function isPrivateIp(address) {
  const value = address.toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIPv4(value)) {
    const [a,b,c] = value.split('.').map(Number);
    return a===0||a===10||a===127||(a===100&&b>=64&&b<=127)||(a===169&&b===254)||(a===172&&b>=16&&b<=31)||(a===192&&(b===168||(b===0&&c===0)||(b===0&&c===2)||(b===88&&c===99)))||(a===198&&(b===18||b===19||b===51&&c===100))||(a===203&&b===0&&c===113)||a>=224;
  }
  if (!net.isIPv6(value)) return true;
  if (value.startsWith('::ffff:')) { const mapped=value.slice(7); return net.isIPv4(mapped) ? isPrivateIp(mapped) : true; }
  return value==='::'||value==='::1'||value.startsWith('fc')||value.startsWith('fd')||/^fe[89ab]/.test(value)||value.startsWith('ff')||value.startsWith('2001:db8:')||value.startsWith('2001:10:')||value.startsWith('2001:2:');
}
async function resolveSafeSmtpHost(host) {
  const normalized=String(host||'').trim().toLowerCase().replace(/^\[|\]$/g,'');
  if(!normalized||normalized==='localhost'||normalized.endsWith('.localhost')||normalized.endsWith('.local')||normalized.endsWith('.internal'))throw new Error('Yerel veya özel SMTP sunucularına izin verilmiyor.');
  const records=net.isIP(normalized)?[{address:normalized,family:net.isIP(normalized)}]:await lookup(normalized,{all:true,verbatim:true});
  if(!records.length||records.some(record=>isPrivateIp(record.address)))throw new Error('SMTP sunucusu özel veya ayrılmış ağ IP adresine çözümlenemez.');
  return records[0];
}
async function smtpSend(settings, message) {
  const port=Number(settings.port||587);const resolved=await resolveSafeSmtpHost(settings.host);let socket;let reader;
  const open=async secure=>new Promise((resolve,reject)=>{const address={host:resolved.address,family:resolved.family,port};socket=secure?tls.connect({...address,servername:net.isIP(settings.host)?undefined:settings.host,rejectUnauthorized:true}):net.connect(address);const event=secure?'secureConnect':'connect';socket.setTimeout(Number(settings.timeoutMs||15000),()=>socket.destroy(new Error('SMTP bağlantı zaman aşımına uğradı.')));socket.once(event,resolve);socket.once('error',reject);});
  const attachReader=()=>{reader=createInterface({input:socket});return reader[Symbol.asyncIterator]();};
  let iterator;
  const reply=async()=>{let lines=[];while(true){const item=await iterator.next();if(item.done)throw new Error('SMTP sunucusu bağlantıyı kapattı.');lines.push(item.value);if(/^\d{3} /.test(item.value))break;}return {code:Number(lines.at(-1).slice(0,3)),text:lines.join('\n')};};
  const command=async(text,codes)=>{socket.write(`${text}\r\n`);const result=await reply();if(!codes.includes(result.code))throw new Error(`SMTP ${result.code}: ${result.text.slice(0,240)}`);return result;};
  try {
    const implicit= settings.tlsMode==='implicit';await open(implicit);iterator=attachReader();const greeting=await reply();if(greeting.code!==220)throw new Error(`SMTP ${greeting.code}: ${greeting.text.slice(0,200)}`);
    await command(`EHLO ${settings.helloName||'prefabrikos.local'}`,[250]);
    if(settings.tlsMode==='starttls'){await command('STARTTLS',[220]);reader.close();socket=tls.connect({socket,servername:settings.host,rejectUnauthorized:true});await new Promise((resolve,reject)=>{socket.once('secureConnect',resolve);socket.once('error',reject);});iterator=attachReader();await command(`EHLO ${settings.helloName||'prefabrikos.local'}`,[250]);}
    if(settings.username){await command('AUTH LOGIN',[334]);await command(Buffer.from(settings.username).toString('base64'),[334]);await command(Buffer.from(decryptSecret(settings.smtpPasswordEncrypted)).toString('base64'),[235]);}
    const from=String(settings.fromAddress||'').replace(/[<>\r\n]/g,'');const to=String(message.to||'').replace(/[<>\r\n]/g,'');if(!from||!to||!/@/.test(from)||!/@/.test(to))throw new Error('Gönderen ve alıcı e-posta adresleri geçerli olmalıdır.');
    await command(`MAIL FROM:<${from}>`,[250]);await command(`RCPT TO:<${to}>`,[250,251]);await command('DATA',[354]);
    const subject=Buffer.from(String(message.subject||'Bildirim').replace(/[\r\n]/g,' ')).toString('base64');const body=Buffer.from(String(message.text||'')).toString('base64').match(/.{1,76}/g)?.join('\r\n')||'';const header=`From: ${String(settings.fromName||'PrefabrikOS').replace(/[<>\r\n]/g,'')} <${from}>\r\nTo: <${to}>\r\n${settings.replyTo?`Reply-To: ${String(settings.replyTo).replace(/[<>\r\n]/g,'')}\r\n`:''}Subject: =?UTF-8?B?${subject}?=\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${body.replace(/^\./gm,'..')}\r\n.`;
    await command(header,[250]);await command('QUIT',[221]);return true;
  } finally { reader?.close();socket?.destroy(); }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const hasAppendOnly = (before = [], after = []) => before.every((x, i) => same(x, after[i]));
const hasDuplicateIds = values => { const ids = values.map(x => x?.id).filter(Boolean); return new Set(ids).size !== ids.length; };
function appendNotifications(state, actor, events) {
  const recipients = users.filter(item => item.tenantId === actor.tenantId && item.active !== false && item.id !== actor.id);
  const existing = new Set((state.notifications || []).map(item => `${item.userId}:${item.eventKey}`));
  const queued = new Set((state.emailQueue || []).map(item => `${item.to}:${item.eventKey}`));
  const emailConfigured = Boolean(state.emailSettings?.host && state.emailSettings?.fromAddress && (!state.emailSettings?.username || state.emailSettings?.smtpPasswordEncrypted));
  for (const event of events) for (const recipient of recipients) {
    const eventKey = `${event.type}:${event.entityId}:${event.revision}`; const unique = `${recipient.id}:${eventKey}`;
    if (existing.has(unique)) continue;
    state.notifications.unshift({ id: randomUUID(), userId: recipient.id, eventKey, type: event.type, title: event.title, detail: event.detail, entityType: event.entityType, entityId: event.entityId, href: event.href, createdAt: new Date().toISOString(), readAt: '' });
    existing.add(unique);
    if(emailConfigured&&recipient.email&&recipient.emailNotifications!==false&&!queued.has(`${recipient.email}:${eventKey}`)){state.emailQueue.unshift({id:randomUUID(),eventKey,to:recipient.email,subject:event.title,text:`${event.title}\n${event.detail}\n\nPrefabrikOS bildirim merkezini açarak kaydı görüntüleyin.`,status:'pending',attempts:0,nextAttemptAt:new Date().toISOString(),createdAt:new Date().toISOString(),sentAt:'',lastError:''});queued.add(`${recipient.email}:${eventKey}`);}
  }
}
function notifyUsers(state, recipients, event) {
  const queued=new Set((state.emailQueue||[]).map(x=>`${x.to}:${event.eventKey}`));
  for(const recipient of recipients){if(!recipient||recipient.active===false)continue;state.notifications.unshift({id:randomUUID(),userId:recipient.id,eventKey:event.eventKey,type:event.type,title:event.title,detail:event.detail,entityType:event.entityType||'handoff',entityId:event.entityId||'',href:event.href||'workflow',createdAt:new Date().toISOString(),readAt:''});if(state.emailSettings?.host&&state.emailSettings?.fromAddress&&(!state.emailSettings?.username||state.emailSettings?.smtpPasswordEncrypted)&&recipient.email&&recipient.emailNotifications!==false&&!queued.has(`${recipient.email}:${event.eventKey}`)){state.emailQueue.unshift({id:randomUUID(),eventKey:event.eventKey,to:recipient.email,subject:event.title,text:`${event.title}\n${event.detail}\n\nPrefabrikOS bildirim merkezini açarak kaydı görüntüleyin.`,status:'pending',attempts:0,nextAttemptAt:new Date().toISOString(),createdAt:new Date().toISOString(),sentAt:'',lastError:''});queued.add(`${recipient.email}:${event.eventKey}`);}}
}
function stateEvents(previous, next) {
  const events = [];
  for (const [key, label, title, ref] of [
    ['leads','Yeni müşteri adayı','Yeni müşteri adayı oluşturuldu','crm'],
    ['quotes','Yeni teklif','Yeni teklif oluşturuldu','quotes'],
    ['orders','Yeni sipariş','Yeni sipariş oluşturuldu','orders'],
  ]) {
    const old = new Map((previous[key] || []).map(item => [item.id, item]));
    for (const item of next[key] || []) {
      const prior = old.get(item.id); const number = item.number || item.name || item.customer || '';
      if (!prior) events.push({ type: `${key}.created`, title, detail: number, entityType: key, entityId: item.id, revision: 'created', href: ref });
      else if (key === 'orders' && prior.stage !== item.stage) events.push({ type: 'orders.stage', title: 'Sipariş departmana aktarıldı', detail: `${number} · ${prior.stage} → ${item.stage}`, entityType: key, entityId: item.id, revision: item.stage, href: ref });
      else if (key === 'quotes' && prior.status !== item.status) events.push({ type: 'quotes.status', title: 'Teklif durumu değişti', detail: `${number} · ${item.status}`, entityType: key, entityId: item.id, revision: item.status, href: ref });
    }
  }
  return events;
}

const orderStageFlows = {
  F: ['Satış müdürü','Ön ödeme kontrolü','Maliyet kontrolü','Teknik ofis','Satınalma','Üretim onayı','Üretimde','Kalite kontrol','Sevk onayı','Bakiye kontrolü','Sevkiyata hazır','Tamamlandı'],
  M: ['Satış müdürü','Ön ödeme kontrolü','Maliyet kontrolü','Teknik ofis','Satınalma','Üretim onayı','Üretimde','Kalite kontrol','Sevk onayı','Bakiye kontrolü','Montajcı ataması','Sevkiyata hazır','Montaj başladı','Montaj tamamlandı','Tamamlandı'],
  T: ['Stok kontrolü','Satış müdürü','Tam ödeme kontrolü','Maliyet kontrolü','Sevk onayı','Sevkiyata hazır','Tamamlandı'],
  S: ['Stok rezervasyonu','Satış müdürü','Tam ödeme kontrolü','Maliyet kontrolü','Sevkiyata hazır','Tamamlandı'],
};
function orderDepartmentKey(stage) {
  if (/satış/i.test(stage)) return 'sales';
  if (/ödeme|avans|bakiye/i.test(stage)) return 'finance';
  if (/maliyet/i.test(stage)) return 'costcontrol';
  if (/teknik ofis/i.test(stage)) return 'technical';
  if (/satın ?alma/i.test(stage)) return 'purchasing';
  if (/stok/i.test(stage)) return 'warehouse';
  if (/üretim/i.test(stage)) return 'production';
  if (/kalite/i.test(stage)) return 'quality';
  if (/montaj/i.test(stage)) return 'assembly';
  if (/sevk/i.test(stage)) return 'shipping';
  return '';
}
function routeOrderStage(state, actor, order, { fromDepartmentId = '', notify = true } = {}) {
  const flow = orderStageFlows[order.type] || orderStageFlows.F;
  const stageIndex = flow.indexOf(order.stage);
  const key = orderDepartmentKey(order.stage);
  if (stageIndex < 0 || !key) return null;
  const department = state.departments.find(item => item.id === key);
  if (!department) return null;
  const now = new Date();
  const policy = state.slaPolicies.find(item => item.departmentId === department.id);
  const departmentUsers = users.filter(item => item.tenantId === actor.tenantId && item.active !== false && (item.departmentId === department.id || (department.id === 'purchasing' && item.role === 'purchasing' && !item.departmentId)));
  const manager = users.find(item => item.id === department.managerUserId && item.tenantId === actor.tenantId && item.active !== false);
  const recipients = [...new Map([manager, ...departmentUsers].filter(Boolean).map(item => [item.id, item])).values()];
  if (!recipients.length) recipients.push(...users.filter(item => item.tenantId === actor.tenantId && item.active !== false && item.role === 'manager'));
  const assignedUser = manager || (departmentUsers.length === 1 ? departmentUsers[0] : null) || (!departmentUsers.length ? recipients[0] : null);
  const handoff = {
    id: randomUUID(), entityType: 'orders', entityId: order.id, orderStage: true, stage: order.stage,
    reference: order.number, fromDepartmentId, toDepartmentId: department.id, fromUserId: actor.id,
    assignedUserId: assignedUser?.id || '', expectedAction: `${order.stage} sürecini tamamla`, note: '',
    dueAt: policy ? new Date(now.getTime() + policy.completionMinutes * 60000).toISOString() : '',
    firstResponseDueAt: policy ? new Date(now.getTime() + policy.firstResponseMinutes * 60000).toISOString() : '',
    completionDueAt: policy ? new Date(now.getTime() + policy.completionMinutes * 60000).toISOString() : '',
    status: 'Bekliyor', createdAt: now.toISOString(), acceptedAt: '', startedAt: '', completedAt: '', returnedAt: '',
    history: [{ action: 'Sipariş süreci departmana aktarıldı', userId: actor.id, userName: actor.name, at: now.toISOString(), note: '' }],
  };
  state.handoffs.unshift(handoff);
  order.currentDepartmentId = department.id; order.currentHandoffId = handoff.id;
  order.progress = Math.max(1, Math.round(((stageIndex + 1) / flow.length) * 100));
  if (notify) notifyUsers(state, recipients, { eventKey: `order-stage:${handoff.id}:created`, type: 'orders.stage-assigned', title: 'Sipariş süreci biriminize aktarıldı', detail: `${order.number} · ${order.stage}`, entityType: 'orders', entityId: order.id, href: 'orders' });
  return handoff;
}
function progressOrderFromHandoff(state, actor, handoff, action) {
  if (!handoff.orderStage || !['complete','return'].includes(action)) return null;
  const order = state.orders.find(item => item.id === handoff.entityId);
  if (!order || order.currentHandoffId !== handoff.id) return null;
  const flow = orderStageFlows[order.type] || orderStageFlows.F;
  const currentIndex = flow.indexOf(order.stage);
  if (currentIndex < 0) return null;
  const nextIndex = action === 'complete' ? Math.min(currentIndex + 1, flow.length - 1) : Math.max(currentIndex - 1, 0);
  const nextStage = flow[nextIndex];
  const now = new Date().toISOString();
  order.stage = nextStage;
  order.history = [...(order.history || []), { stage: nextStage, at: now, by: actor.name, note: action === 'return' ? 'Önceki sürece iade edildi.' : 'Departman süreci tamamlandı.' }];
  order.currentHandoffId = '';
  order.currentDepartmentId = '';
  order.progress = nextStage === 'Tamamlandı' ? 100 : Math.max(1, Math.round(((nextIndex + 1) / flow.length) * 100));
  if (nextStage !== 'Tamamlandı') routeOrderStage(state, actor, order, { fromDepartmentId: handoff.toDepartmentId });
  state.activity ||= [];
  state.activity.unshift({ id: randomUUID(), title: action === 'return' ? 'Sipariş süreci önceki birime gönderildi' : nextStage === 'Tamamlandı' ? 'Sipariş tamamlandı' : 'Sipariş sonraki departmana aktarıldı', detail: `${order.number} · ${order.stage}`, time: 'Az önce', initials: String(actor.name || '').split(/\s+/).map(value => value[0] || '').slice(0,2).join(''), color: 'green' });
  return order;
}

const authCleanupTimer = setInterval(() => { const now = Date.now(); for (const [key, state] of loginAttempts) if (now - state.startedAt > LOGIN_WINDOW_MS) loginAttempts.delete(key); for (const [key, state] of requestLimits) if (now - state.startedAt > LOGIN_WINDOW_MS) requestLimits.delete(key); }, 60_000);
authCleanupTimer.unref();

const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
let automationRunning=false;
async function processAutomation() {
  if(automationRunning)return;automationRunning=true;
  try {
    for(const company of companies().filter(x=>x.active!==false)){
      const reserved=await withStateLock(async()=>{const state=await readState(company.id);let changed=false;const now=Date.now();
        for(const handoff of state.handoffs){if(['Tamamlandı','Geri Gönderildi'].includes(handoff.status))continue;const policy=state.slaPolicies.find(x=>x.departmentId===handoff.toDepartmentId);if(!policy)continue;const dept=state.departments.find(x=>x.id===handoff.toDepartmentId);const manager=users.find(x=>x.id===dept?.managerUserId&&x.tenantId===company.id)||users.find(x=>x.tenantId===company.id&&x.role==='manager'&&x.active!==false);const assignee=users.find(x=>x.id===handoff.assignedUserId&&x.tenantId===company.id);
          const slaRecipients=[assignee,manager].filter((x,i,a)=>x&&a.findIndex(y=>y.id===x.id)===i);
          if(handoff.completionDueAt&&policy.reminderMinutes>0&&now>=Date.parse(handoff.completionDueAt)-policy.reminderMinutes*60000&&now<Date.parse(handoff.completionDueAt)&&!handoff.reminderSentAt){notifyUsers(state,slaRecipients,{eventKey:`sla:${handoff.id}:reminder`,type:'sla.reminder',title:'SLA süresi yaklaşıyor',detail:`${handoff.reference} · ${dept?.name||'Departman'} işlemi için hedef süre yaklaşıyor.`,entityId:handoff.entityId});handoff.reminderSentAt=new Date().toISOString();changed=true;}
          if(handoff.status==='Bekliyor'&&handoff.firstResponseDueAt&&now>=Date.parse(handoff.firstResponseDueAt)&&!handoff.responseEscalatedAt){notifyUsers(state,slaRecipients,{eventKey:`sla:${handoff.id}:first-response`,type:'sla.first-response',title:'SLA ilk yanıt süresi aşıldı',detail:`${handoff.reference} · ${dept?.name||'Departman'} iş devrini teslim almadı.`,entityId:handoff.entityId});handoff.responseEscalatedAt=new Date().toISOString();changed=true;}
          if(handoff.completionDueAt&&now>=Date.parse(handoff.completionDueAt)&&!handoff.completionEscalatedAt){notifyUsers(state,[manager],{eventKey:`sla:${handoff.id}:completion`,type:'sla.completion',title:'SLA tamamlama süresi aşıldı',detail:`${handoff.reference} · ${dept?.name||'Departman'} işlemi gecikti.`,entityId:handoff.entityId});handoff.completionEscalatedAt=new Date().toISOString();changed=true;}
        }
        for(const item of state.emailQueue)if(item.status==='sending'){item.status='pending';item.nextAttemptAt=new Date().toISOString();changed=true;}
        const next=state.emailQueue.find(item=>item.status==='pending'&&Date.parse(item.nextAttemptAt||'')<=now);if(next){next.status='sending';next.attempts=Number(next.attempts||0)+1;changed=true;}
        if(changed)await saveState(state,company.id);return next?{id:next.id,item:next,settings:state.emailSettings}:null;
      }, company.id);
      if(reserved){let error='';try{if(!reserved.settings?.host||!reserved.settings?.fromAddress||(reserved.settings.username&&!reserved.settings.smtpPasswordEncrypted))throw new Error('SMTP ayarları yapılandırılmamış.');await smtpSend(reserved.settings,reserved.item);}catch(reason){error=String(reason.message||'E-posta gönderilemedi.').slice(0,240);}
        await withStateLock(async()=>{const state=await readState(company.id);const item=state.emailQueue.find(x=>x.id===reserved.id);if(!item)return;if(!error){item.status='sent';item.sentAt=new Date().toISOString();item.lastError='';}else if(item.attempts>=5){item.status='failed';item.lastError=error;}else{item.status='pending';item.lastError=error;item.nextAttemptAt=new Date(Date.now()+Math.min(3600000,15000*2**item.attempts)).toISOString();}await saveState(state,company.id);}, company.id);
      }
    }
  } finally { automationRunning=false; }
}
const server = createServer((req, res) => requestContext.run({ tenantId: null }, async () => {
  res._acceptEncoding = String(req.headers['accept-encoding'] || '');
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  let pathname = '/';
  try {
    pathname = new URL(req.url || '/', 'http://localhost').pathname;
    if (pathname === '/api/auth/login' && !allowRequest(req,'auth-login',12,60_000)) return json(res,429,{error:'Çok fazla giriş denemesi. Lütfen biraz sonra tekrar deneyin.'},{'Retry-After':'60'});
    if (pathname === '/api/email/test' && !allowRequest(req,'email-test',5,5*60_000)) return json(res,429,{error:'E-posta test sınırına ulaşıldı. Beş dakika sonra tekrar deneyin.'},{'Retry-After':'300'});
    if (pathname.startsWith('/api/') && !['GET','HEAD','OPTIONS'].includes(req.method) && pathname !== '/api/auth/login' && !allowRequest(req,'api-write',120,60_000)) return json(res,429,{error:'Çok fazla işlem isteği. Lütfen biraz sonra tekrar deneyin.'},{'Retry-After':'60'});
    if (pathname === '/api/health') { res.writeHead(200, headers); return res.end(JSON.stringify({ ok: true })); }
    if (pathname === '/api/auth/login' && req.method === 'POST') {
      const body = await readBody(req); const username = String(body.username || '').trim().toLocaleLowerCase('tr-TR'); const user = users.find(u => u.username.toLocaleLowerCase('tr-TR') === username);
      const ip = clientIp(req); const key = `${ip}|${username}`; const now = Date.now(); const attempt = loginAttempts.get(key);
      if (attempt && now - attempt.startedAt < LOGIN_WINDOW_MS && attempt.count >= LOGIN_MAX_ATTEMPTS) return json(res, 429, { error: 'Çok fazla giriş denemesi. 15 dakika sonra tekrar deneyin.' }, { 'Retry-After': String(Math.ceil((LOGIN_WINDOW_MS - (now - attempt.startedAt)) / 1000)) });
      const valid = await canCompare(String(body.password || ''), user || users[0]);
      const companyActive = !user?.tenantId || companies().some(company => company.id === user.tenantId && company.active !== false && subscriptionAllows(company));
      if (!user || user.active === false || !companyActive || !valid) { const current = loginAttempts.get(key); if (!current || now - current.startedAt >= LOGIN_WINDOW_MS) loginAttempts.set(key, { startedAt: now, count: 1 }); else current.count++; return json(res, 401, { error: 'Kullanıcı adı veya parola hatalı.' }); }
      loginAttempts.delete(key);
      const token = signedSession(user); const secure = cookieSecure(req) ? '; Secure' : '';
      return json(res, 200, publicUser(user), { 'Set-Cookie': `prefabrikos_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=43200${secure}` });
    }
    if (pathname === '/api/auth/me' && req.method === 'GET') { const user = currentUser(req); return user ? json(res, 200, publicUser(user)) : json(res, 401, { error: 'Oturum açın.' }); }
    if (pathname === '/api/auth/logout' && req.method === 'POST') { const secure = cookieSecure(req) ? '; Secure' : ''; return json(res, 200, { ok: true }, { 'Set-Cookie': `prefabrikos_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}` }); }
    if (pathname === '/api/admin/overview' && req.method === 'GET') {
      if (!validateUser(req, res, ['superadmin'])) return;
      const overview = await Promise.all(companies().map(async company => {
        const state = await readState(company.id); const tenantUsers = users.filter(item => item.tenantId === company.id);
        return { ...company, departments: state.departments, userCount: tenantUsers.length, activeUserCount: tenantUsers.filter(item => item.active !== false).length, counts: { leads: state.leads.length, quotes: state.quotes.length, orders: state.orders.length, materials: state.materials.length } };
      }));
      return json(res, 200, { companies: overview, users: users.filter(item => item.role !== 'superadmin').map(publicUser), modules:MODULES, roles:ROLE_TEMPLATES.map(([id,name,systemRole,modules])=>({id,name,systemRole,modules})), totals: { companies: overview.length, users: users.filter(item => item.role !== 'superadmin').length, activeCompanies: overview.filter(item => item.active !== false).length } });
    }
    if (pathname === '/api/admin/companies' && req.method === 'POST') {
      if (!validateUser(req, res, ['superadmin'])) return;
      if (tenantMode) return json(res,403,{error:'Ayrı firma sunucusunda başka firmalar eklenemez.'});
      return await withStateLock(async () => {
        const body = await readBody(req); const name = String(body.name || '').trim(); const adminName = String(body.adminName || '').trim(); const username = String(body.username || '').trim(); const password = String(body.password || '');
        if (!name || !adminName || !username || password.length < 8) return json(res, 400, { error: 'Şirket adı, yönetici adı, kullanıcı adı ve en az 8 karakterli parola zorunludur.' });
        if (users.some(item => item.username.toLocaleLowerCase('tr-TR') === username.toLocaleLowerCase('tr-TR'))) return json(res, 409, { error: 'Bu kullanıcı adı kullanımda.' });
        const company = { id: randomUUID(), name, active: true, subscription:DEFAULT_SUBSCRIPTION(), createdAt: new Date().toISOString() };
        const account = await makeUser({ username, name: adminName, role: 'manager', roles:['company_manager'], tenantId: company.id, password });
        account.email = String(body.adminEmail || '').trim(); account.departmentId = 'sales'; account.emailNotifications = true;
        platform.companies.push(company); platform.users.push(account); await savePlatform();
        return json(res, 201, { company, user: publicUser(account) });
      });
    }
    if (pathname === '/api/admin/users' && req.method === 'POST') {
      if (!validateUser(req, res, ['superadmin'])) return;
      return await withStateLock(async () => {
        const body = await readBody(req); const tenantId = tenantMode ? defaultTenantId : String(body.tenantId || ''); const name = String(body.name || '').trim(); const username = String(body.username || '').trim(); const password = String(body.password || ''); const roleIds=Array.isArray(body.roles)?[...new Set(body.roles)]:[];const email=String(body.email||'').trim();
        if (!companies().some(company => company.id === tenantId && company.active !== false) || !name || !username || password.length < 8 || !roleIds.length || roleIds.length>5 || roleIds.some(id=>!ROLE_MAP.has(id))) return json(res, 400, { error: 'Aktif şirket, ad, kullanıcı adı, en az bir geçerli rol ve en az 8 karakterli parola zorunludur.' });
        if(email&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return json(res,400,{error:'Geçerli bir e-posta adresi girin.'});
        const tenantState=await readState(tenantId);
        if(body.departmentId&&!tenantState.departments.some(item=>item.id===body.departmentId))return json(res,400,{error:'Departman seçilen şirkete ait değil.'});
        if (users.some(item => item.username.toLocaleLowerCase('tr-TR') === username.toLocaleLowerCase('tr-TR'))) return json(res, 409, { error: 'Bu kullanıcı adı kullanımda.' });
        const role='company_owner'===roleIds[0]||roleIds.includes('company_owner')||roleIds.includes('company_manager')?'manager':roleIds.some(id=>ROLE_MAP.get(id)?.systemRole==='purchasing')?'purchasing':'employee';
        const account = await makeUser({ username, name, role, roles:roleIds, tenantId, password }); account.email = email; account.departmentId = String(body.departmentId || ''); account.emailNotifications = body.emailNotifications !== false; platform.users.push(account); await savePlatform();
        return json(res, 201, publicUser(account));
      });
    }
    if (pathname.startsWith('/api/admin/companies/') && req.method === 'PATCH') {
      if (!validateUser(req, res, ['superadmin'])) return;
      if (tenantMode) return json(res,403,{error:'Firma sunucusu ayarları dağıtım ortamından yönetilir.'});
      return await withStateLock(async () => {
        const id = pathname.slice('/api/admin/companies/'.length); const company = companies().find(item => item.id === id);
        if (!company) return json(res, 404, { error: 'Şirket bulunamadı.' });
        const body = await readBody(req); if (typeof body.active === 'boolean') company.active = body.active; if (typeof body.name === 'string' && body.name.trim()) company.name = body.name.trim();
        if(body.subscription){const sub=body.subscription;const statuses=['active','trial','grace','suspended','expired','cancelled'];if(!String(sub.planName||'').trim()||!statuses.includes(sub.status)||!Array.isArray(sub.modules)||sub.modules.some(id=>!ALL_MODULE_IDS.includes(id))||sub.startsAt&&!/^\d{4}-\d{2}-\d{2}$/.test(sub.startsAt)||sub.endsAt&&!/^\d{4}-\d{2}-\d{2}$/.test(sub.endsAt))return json(res,400,{error:'Abonelik adı, durumu, tarihleri veya modül listesi geçersiz.'});company.subscription={planName:String(sub.planName).trim().slice(0,80),status:sub.status,startsAt:String(sub.startsAt||''),endsAt:String(sub.endsAt||''),modules:[...new Set(sub.modules)],updatedAt:new Date().toISOString(),updatedBy:currentUser(req)?.id||''};}
        await savePlatform(); return json(res, 200, company);
      });
    }
    if (pathname.startsWith('/api/admin/users/') && req.method === 'PATCH') {
      if (!validateUser(req, res, ['superadmin'])) return;
      return await withStateLock(async () => {
        const id = pathname.slice('/api/admin/users/'.length); const account = users.find(item => item.id === id && item.role !== 'superadmin');
        if (!account || (tenantMode && account.tenantId!==defaultTenantId)) return json(res, 404, { error: 'Kullanıcı bulunamadı.' });
        const body = await readBody(req);
        if(typeof body.email==='string'&&body.email.trim()&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email.trim()))return json(res,400,{error:'Geçerli bir e-posta adresi girin.'});
        if(typeof body.departmentId==='string'&&body.departmentId){const tenantState=await readState(account.tenantId);if(!tenantState.departments.some(item=>item.id===body.departmentId))return json(res,400,{error:'Departman bu şirkete ait değil.'});}
        if (typeof body.active === 'boolean') account.active = body.active;
        if (typeof body.name === 'string' && body.name.trim()) account.name = body.name.trim();
        if (typeof body.email === 'string') account.email = body.email.trim();
        if (typeof body.departmentId === 'string') account.departmentId = body.departmentId;
        if (typeof body.emailNotifications === 'boolean') account.emailNotifications = body.emailNotifications;
        if(Array.isArray(body.roles)){const roleIds=[...new Set(body.roles)];if(!roleIds.length||roleIds.length>5||roleIds.some(id=>!ROLE_MAP.has(id)))return json(res,400,{error:'Bir ila beş geçerli rol seçin.'});account.roles=roleIds;account.role=roleIds.includes('company_owner')||roleIds.includes('company_manager')?'manager':roleIds.some(id=>ROLE_MAP.get(id)?.systemRole==='purchasing')?'purchasing':'employee';}
        if (body.password) { if (String(body.password).length < 8) return json(res, 400, { error: 'Parola en az 8 karakter olmalıdır.' }); const credentials = await makeUser({ ...account, password: String(body.password) }); account.salt = credentials.salt; account.passwordHash = credentials.passwordHash; }
        await savePlatform(); return json(res, 200, publicUser(account));
      });
    }
    if (pathname === '/api/workflow' && req.method === 'GET') {
      const user = validateUser(req, res); if (!user) return;
      const state = await readState(user.tenantId);
      return json(res, 200, { departments: state.departments, handoffs: state.handoffs, slaPolicies: state.slaPolicies, users: users.filter(x=>x.tenantId===user.tenantId&&x.active!==false).map(publicUser), notifications: state.notifications.filter(x=>x.userId===user.id).sort((a,b)=>b.createdAt.localeCompare(a.createdAt)), emailSettings: { ...state.emailSettings, smtpPasswordEncrypted: undefined, hasPassword: Boolean(state.emailSettings?.smtpPasswordEncrypted) }, emailQueue: state.emailQueue.filter(x=>x.status==='failed'||x.status==='pending').map(({id,status,to,subject,attempts,nextAttemptAt,lastError,createdAt})=>({id,status,to,subject,attempts,nextAttemptAt,lastError,createdAt})) });
    }
    if (pathname === '/api/email/settings' && req.method === 'GET') {
      const user=validateUser(req,res,['manager']);if(!user)return;const state=await readState(user.tenantId);const s=state.emailSettings||{};
      return json(res,200,{host:s.host||'',port:s.port||587,tlsMode:s.tlsMode||'starttls',username:s.username||'',fromName:s.fromName||'',fromAddress:s.fromAddress||'',replyTo:s.replyTo||'',timeoutMs:s.timeoutMs||15000,hasPassword:Boolean(s.smtpPasswordEncrypted)});
    }
    if (pathname === '/api/email/settings' && req.method === 'POST') {
      const user=validateUser(req,res,['manager']);if(!user)return;
      return await withStateLock(async()=>{const body=await readBody(req);const host=String(body.host||'').trim();const fromAddress=String(body.fromAddress||'').trim();const port=Number(body.port||587);if(!host||!fromAddress.includes('@')||!(port>0&&port<65536)||!['none','starttls','implicit'].includes(body.tlsMode))return json(res,400,{error:'SMTP sunucu, geçerli gönderen adresi, port ve TLS türü zorunludur.'});try{await resolveSafeSmtpHost(host)}catch{return json(res,400,{error:'SMTP adresi çözümlenemedi veya özel ağ adresi kullanıyor.'});}const state=await readState(user.tenantId);const prev=state.emailSettings||{};const next={host,port,tlsMode:body.tlsMode,username:String(body.username||''),fromName:String(body.fromName||''),fromAddress,replyTo:String(body.replyTo||''),timeoutMs:Math.min(60000,Math.max(3000,Number(body.timeoutMs||15000))),smtpPasswordEncrypted:body.clearPassword?'':String(body.password||'')?encryptSecret(String(body.password)):prev.smtpPasswordEncrypted||'',updatedAt:new Date().toISOString(),updatedBy:user.id};if(next.username&&!next.smtpPasswordEncrypted)return json(res,400,{error:'SMTP kullanıcı adı kullanılıyorsa parola da girilmelidir.'});state.emailSettings=next;await saveState(state,user.tenantId);return json(res,200,{ok:true,hasPassword:Boolean(next.smtpPasswordEncrypted)});});
    }
    if (pathname === '/api/email/test' && req.method === 'POST') {
      const user=validateUser(req,res,['manager']);if(!user)return;const body=await readBody(req);const state=await readState(user.tenantId);if(!state.emailSettings?.host)return json(res,400,{error:'Önce SMTP ayarlarını kaydedin.'});
      try{await smtpSend(state.emailSettings,{to:String(body.to||''),subject:'PrefabrikOS SMTP bağlantı testi',text:`Bu test e-postası ${new Date().toLocaleString('tr-TR')} tarihinde gönderildi.`});return json(res,200,{ok:true});}catch(error){return json(res,502,{error:`SMTP testi başarısız: ${String(error.message||'Bağlantı kurulamadı.').slice(0,240)}`});}
    }
    if (pathname.startsWith('/api/email/queue/') && req.method === 'POST') {
      const user=validateUser(req,res,['manager']);if(!user)return;return await withStateLock(async()=>{const id=pathname.slice('/api/email/queue/'.length);const state=await readState(user.tenantId);const item=state.emailQueue.find(x=>x.id===id);if(!item)return json(res,404,{error:'E-posta kuyruğu kaydı bulunamadı.'});item.status='pending';item.attempts=0;item.nextAttemptAt=new Date().toISOString();item.lastError='';await saveState(state,user.tenantId);return json(res,200,{ok:true});});
    }
    if (pathname === '/api/departments' && req.method === 'POST') {
      const user = validateUser(req,res,['manager']); if (!user) return;
      return await withStateLock(async()=>{ const body=await readBody(req); const name=String(body.name||'').trim(); if(!name)return json(res,400,{error:'Departman adı zorunludur.'}); const state=await readState(user.tenantId); const existing=body.id?state.departments.find(x=>x.id===body.id):null; if(existing){existing.name=name;existing.managerUserId=String(body.managerUserId||'');} else { if(state.departments.some(x=>x.name.toLocaleLowerCase('tr-TR')===name.toLocaleLowerCase('tr-TR')))return json(res,409,{error:'Bu departman zaten var.'}); state.departments.push({id:randomUUID(),name,managerUserId:String(body.managerUserId||'')}); } await saveState(state,user.tenantId); return json(res,200,{departments:state.departments}); });
    }
    if (pathname === '/api/sla-policies' && req.method === 'POST') {
      const user=validateUser(req,res,['manager']);if(!user)return;
      return await withStateLock(async()=>{const body=await readBody(req);const state=await readState(user.tenantId);if(!state.departments.some(x=>x.id===body.departmentId))return json(res,400,{error:'Geçerli departman seçin.'});const firstResponseMinutes=Number(body.firstResponseMinutes),completionMinutes=Number(body.completionMinutes),reminderMinutes=Number(body.reminderMinutes);if(!(firstResponseMinutes>0&&completionMinutes>=firstResponseMinutes&&reminderMinutes>0))return json(res,400,{error:'SLA süreleri geçerli olmalıdır; tamamlama süresi ilk yanıt süresinden uzun olmalıdır.'});const policy={id:body.id||randomUUID(),departmentId:body.departmentId,firstResponseMinutes,completionMinutes,reminderMinutes,updatedAt:new Date().toISOString(),updatedBy:user.id};const index=state.slaPolicies.findIndex(x=>x.departmentId===policy.departmentId);if(index>=0){policy.id=state.slaPolicies[index].id;state.slaPolicies[index]=policy}else state.slaPolicies.push(policy);await saveState(state,user.tenantId);return json(res,200,policy);});
    }
    if (pathname === '/api/handoffs' && req.method === 'POST') {
      const user=validateUser(req,res);if(!user)return;
      return await withStateLock(async()=>{const body=await readBody(req);const state=await readState(user.tenantId);const from=state.departments.find(x=>x.id===body.fromDepartmentId),to=state.departments.find(x=>x.id===body.toDepartmentId);if(!from||!to||from.id===to.id)return json(res,400,{error:'Farklı kaynak ve hedef departman seçin.'});const entityType=String(body.entityType||'orders');if(!['leads','quotes','orders'].includes(entityType))return json(res,400,{error:'Geçerli kayıt türü seçin.'});const entityId=String(body.entityId||'');if(!state[entityType]?.some(x=>x.id===entityId))return json(res,404,{error:'Aktarılacak kayıt bulunamadı.'});const assigned=users.find(x=>x.id===body.assignedUserId&&x.tenantId===user.tenantId&&x.active!==false);if(body.assignedUserId&&!assigned)return json(res,400,{error:'Atanan kullanıcı bu firmada aktif değil.'});if(assigned?.departmentId&&assigned.departmentId!==to.id)return json(res,400,{error:'Atanan kullanıcı hedef departmana bağlı değil.'});const policy=state.slaPolicies.find(x=>x.departmentId===to.id);const now=new Date();const reference=String(body.reference||'').trim();if(!reference||!String(body.expectedAction||'').trim())return json(res,400,{error:'Kayıt referansı ve beklenen işlem zorunludur.'});const handoff={id:randomUUID(),entityType,entityId,reference,fromDepartmentId:from.id,toDepartmentId:to.id,fromUserId:user.id,assignedUserId:assigned?.id||'',expectedAction:String(body.expectedAction).trim(),dueAt:body.dueAt||'',firstResponseDueAt:policy?new Date(now.getTime()+policy.firstResponseMinutes*60000).toISOString():'',completionDueAt:body.dueAt||(policy?new Date(now.getTime()+policy.completionMinutes*60000).toISOString():''),status:'Bekliyor',createdAt:now.toISOString(),acceptedAt:'',startedAt:'',completedAt:'',returnedAt:'',history:[{action:'Aktarıldı',userId:user.id,userName:user.name,at:now.toISOString(),note:String(body.note||'')}]};state.handoffs.unshift(handoff);const targetManager=users.find(x=>x.id===to.managerUserId&&x.tenantId===user.tenantId&&x.active!==false);const recipients=assigned?[assigned]:targetManager?[targetManager]:users.filter(x=>x.tenantId===user.tenantId&&x.active!==false&&x.role==='manager'&&x.id!==user.id);notifyUsers(state,recipients,{eventKey:`handoff:${handoff.id}:created`,type:'handoff.created',title:'Yeni iş devri',detail:`${reference} · ${from.name} → ${to.name}`,entityType,entityId});await saveState(state,user.tenantId);return json(res,201,handoff);});
    }
    if (pathname.startsWith('/api/handoffs/') && req.method === 'PATCH') {
      const user=validateUser(req,res);if(!user)return;
      return await withStateLock(async()=>{
        const id=pathname.slice('/api/handoffs/'.length);const body=await readBody(req);const state=await readState(user.tenantId);
        const handoff=state.handoffs.find(x=>x.id===id);if(!handoff)return json(res,404,{error:'İş devri bulunamadı.'});
        const department=state.departments.find(x=>x.id===handoff.toDepartmentId);
        const isMember=user.departmentId===handoff.toDepartmentId||(handoff.toDepartmentId==='purchasing'&&user.role==='purchasing'&&!user.departmentId);
        const isGlobalManager=user.role==='manager'&&!user.departmentId;
        if(handoff.assignedUserId!==user.id&&department?.managerUserId!==user.id&&!isMember&&!isGlobalManager)return json(res,403,{error:'Bu iş devri yalnızca hedef departman ve yetkili kullanıcılar tarafından güncellenebilir.'});
        const actions={accept:['Bekliyor','Teslim Alındı','Teslim alındı'],start:['Teslim Alındı','İşlemde','İşleme başlandı'],return:['Bekliyor','Geri Gönderildi','Eksik bilgi nedeniyle geri gönderildi'],complete:['İşlemde','Tamamlandı','İşlem tamamlandı']};
        const transition=actions[body.action];if(!transition||handoff.status!==transition[0])return json(res,409,{error:'İş devri bu durumdan ilerletilemiyor.'});
        const now=new Date().toISOString();handoff.status=transition[1];if(body.action==='accept')handoff.acceptedAt=now;if(body.action==='start')handoff.startedAt=now;if(body.action==='complete')handoff.completedAt=now;if(body.action==='return')handoff.returnedAt=now;
        handoff.history.push({action:transition[2],userId:user.id,userName:user.name,at:now,note:String(body.note||'')});
        const recipients=users.filter(x=>x.tenantId===user.tenantId&&x.active!==false&&(x.id===handoff.fromUserId||x.id===handoff.assignedUserId)&&x.id!==user.id);
        notifyUsers(state,recipients,{eventKey:`handoff:${handoff.id}:${handoff.status}`,type:'handoff.updated',title:'İş devri güncellendi',detail:`${handoff.reference} · ${handoff.status}`,entityType:handoff.entityType,entityId:handoff.entityId,href:'orders'});
        const order=progressOrderFromHandoff(state,user,handoff,body.action);
        if(order&&body.action==='complete'){
          if(order.stage==='Tamamlandı')notifyUsers(state,users.filter(x=>x.tenantId===user.tenantId&&x.active!==false&&x.role==='manager'),{eventKey:`order:${order.id}:completed`,type:'orders.completed',title:'Sipariş tamamlandı',detail:order.number,entityType:'orders',entityId:order.id,href:'orders'});
        }
        await saveState(state,user.tenantId);return json(res,200,{handoff,order});
      });
    }
    if (pathname === '/api/orders/from-quote' && req.method === 'POST') {
      const user=validateUser(req,res);if(!user)return;
      return await withStateLock(async()=>{
        const body=await readBody(req,2_000_000);const state=await readState(user.tenantId);const quote=state.quotes.find(item=>item.id===body.quoteId);
        if(!quote)return json(res,404,{error:'Teklif bulunamadı.'});
        if(['Reddedildi','Siparişe aktarıldı'].includes(quote.status)||state.orders.some(item=>item.quoteId===quote.id)||quote.orderId)return json(res,409,{error:'Reddedilmiş veya daha önce siparişe dönüştürülmüş teklifler dönüştürülemez.'});
        const type=String(body.type||'');const items=Array.isArray(body.items)?body.items:[];const documents=Array.isArray(body.documents)?body.documents:[];
        if(!['F','M','T','S'].includes(type)||!Number.isFinite(Date.parse(body.orderDate||''))||!items.length||items.length>100)return json(res,400,{error:'Sipariş tipi, tarihi ve en az bir sipariş kalemi zorunludur.'});
        if(items.some(item=>!String(item.productType||'').trim()||!String(item.description||'').trim()||!(Number(item.quantity)>0)||!String(item.unit||'').trim()||!(Number(item.unitPrice)>=0)))return json(res,400,{error:'Sipariş kalemlerinde ürün tipi, ürün adı, miktar, birim ve fiyat bilgileri gereklidir.'});
        if(!String(body.customer||'').trim()||String(body.customer).trim()!==String(quote.customer||'').trim())return json(res,400,{error:'Sipariş müşterisi kabul edilen teklifle aynı olmalıdır.'});
        if(!documents.length||documents.length>20||!documents.some(file=>file.documentType==='Sözleşme'))return json(res,400,{error:'En az bir sözleşme dosyası eklenmesi zorunludur.'});
        if(documents.some(file=>!['Sözleşme','Dekont','DWG','Şartname','Detay formu','Diğer'].includes(file.documentType)||!/^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i.test(file.id||'')||!String(file.name||'').trim()||Number(file.size)>8_000_000))return json(res,400,{error:'Evrak türü veya dosya bilgisi geçersiz.'});
        for(const file of documents){try{await fs.access(path.join(dataDir,'uploads',`${file.id}.bin`));}catch{return json(res,400,{error:`${file.name} dosyası yüklenmemiş.`});}}
        const total=items.reduce((sum,item)=>sum+Number(item.quantity)*Number(item.unitPrice),0);const advanceRequired=Number(body.advanceRequired||0),advanceReceived=Number(body.advanceReceived||0);
        if(!Number.isFinite(advanceRequired)||!Number.isFinite(advanceReceived)||advanceRequired<0||advanceReceived<0||advanceReceived>total)return json(res,400,{error:'Avans tutarları geçersiz; alınan avans sipariş toplamını aşamaz.'});
        const now=new Date();const stages={F:['Satış müdürü','Ön ödeme kontrolü','Maliyet kontrolü','Teknik ofis','Satınalma','Üretim onayı','Üretimde','Kalite kontrol','Sevk onayı','Bakiye kontrolü','Sevkiyata hazır','Tamamlandı'],M:['Satış müdürü','Ön ödeme kontrolü','Maliyet kontrolü','Teknik ofis','Satınalma','Üretim onayı','Üretimde','Kalite kontrol','Sevk onayı','Bakiye kontrolü','Montajcı ataması','Sevkiyata hazır','Montaj başladı','Montaj tamamlandı','Tamamlandı'],T:['Stok kontrolü','Satış müdürü','Tam ödeme kontrolü','Maliyet kontrolü','Sevk onayı','Sevkiyata hazır','Tamamlandı'],S:['Stok rezervasyonu','Satış müdürü','Tam ödeme kontrolü','Maliyet kontrolü','Sevkiyata hazır','Tamamlandı']}[type];
        const number=`SIP-${now.getFullYear()}-${String(Math.max(0,...state.orders.map(item=>Number(item.number?.match(/-(\d+)$/)?.[1]||0)))+1).padStart(3,'0')}`;const id=randomUUID();const stage=stages[0];
        const order={id,number,quoteId:quote.id,leadId:quote.leadId||'',customer:String(quote.customer).trim(),product:[...new Set(items.map(item=>item.description.trim()))].join(', '),items:items.map(item=>({productType:String(item.productType).trim(),description:String(item.description).trim(),quantity:Number(item.quantity),unit:String(item.unit).trim(),unitPrice:Number(item.unitPrice),total:Number(item.quantity)*Number(item.unitPrice)})),amount:total,type,stage,progress:Math.round(100/stages.length),due:body.plannedDeliveryAt?new Date(body.plannedDeliveryAt).toLocaleDateString('tr-TR'):'Termin belirlenmedi',orderDate:now.toISOString(),recordedOrderDate:new Date(body.orderDate).toISOString(),plannedDeliveryAt:body.plannedDeliveryAt?new Date(body.plannedDeliveryAt).toISOString():'',advanceRequired,advanceReceived,advancePaymentDate:String(body.advancePaymentDate||''),advancePaymentMethod:String(body.advancePaymentMethod||'Banka havalesi'),transportResponsibility:String(body.transportResponsibility||'Müşteriye ait'),documents:documents.map(file=>({id:file.id,name:String(file.name).slice(0,180),type:String(file.type||'application/octet-stream').slice(0,120),size:Number(file.size)||0,documentType:file.documentType})),notes:String(body.notes||'').slice(0,5000),owner:user.name,color:'teal',history:[{stage,at:now.toISOString(),by:user.name}]};
        state.orders.unshift(order);quote.status='Siparişe aktarıldı';quote.orderId=id;quote.orderNumber=number;
        if(!routeOrderStage(state,user,order))return json(res,500,{error:'Siparişin ilk departman devri oluşturulamadı.'});
        if(quote.leadId){const lead=state.leads.find(item=>item.id===quote.leadId);if(lead)lead.stage='Kazanıldı';}
        if(advanceReceived>0)state.financeEntries.unshift({id:randomUUID(),paymentId:randomUUID(),type:'Müşteri avans tahsilatı',orderId:id,supplier:order.customer,customer:order.customer,amount:advanceReceived,date:String(body.advancePaymentDate||now.toISOString().slice(0,10)),reference:number,user:user.name,createdAt:now.toISOString()});
        appendNotifications(state,user,[{type:'orders.created',title:'Teklif siparişe dönüştürüldü',detail:`${quote.number} → ${number}`,entityType:'orders',entityId:id,revision:'created',href:'orders'}]);
        await saveState(state,user.tenantId);return json(res,201,order);
      });
    }
    if (pathname === '/api/uploads' && req.method === 'POST') {
      const user = validateUser(req, res); if (!user) return;
      const body = await readBody(req, 12_000_000);
      const name = String(body.name || 'dosya').replace(/[/\\\r\n]/g, '_').slice(0, 180);
      const type = String(body.type || 'application/octet-stream').slice(0, 120);
      const base64 = String(body.data || '').replace(/^data:[^,]*;base64,/, '');
      if (!name || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) return json(res, 400, { error: 'Dosya verisi geçersiz.' });
      const bytes = Buffer.from(base64, 'base64');
      if (!bytes.length || bytes.length > 8_000_000) return json(res, 413, { error: 'Dosya boyutu 8 MB sınırını aşamaz.' });
      const id = randomUUID(); const uploadDir = path.join(dataDir, 'uploads');
      await fs.mkdir(uploadDir, { recursive: true }); await fs.writeFile(path.join(uploadDir, `${id}.bin`), bytes, { flag: 'wx' });
      return json(res, 201, { id, name, type, size: bytes.length });
    }
    if (pathname.startsWith('/api/uploads/') && req.method === 'GET') {
      const user = validateUser(req, res); if (!user) return;
      const id = pathname.slice('/api/uploads/'.length);
      if (!/^[0-9a-f-]{36}$/i.test(id)) return json(res, 400, { error: 'Dosya kimliği geçersiz.' });
      const state = await readState(user.tenantId); const attachment = [...state.quotes.flatMap(q => q.attachments || []),...state.orders.flatMap(order => order.documents || []),...(state.financeDocuments||[]).flatMap(doc=>doc.file?[doc.file]:[])].find(file => file.id === id);
      if (!attachment) return json(res, 404, { error: 'Dosya bulunamadı.' });
      const bytes = await fs.readFile(path.join(dataDir, 'uploads', `${id}.bin`));
      const safeName = encodeURIComponent(attachment.name || 'dosya').replace(/['()]/g, char => `%${char.charCodeAt(0).toString(16)}`);
      res.writeHead(200, { 'Content-Type': attachment.type || 'application/octet-stream', 'Content-Length': bytes.length, 'Content-Disposition': `attachment; filename*=UTF-8''${safeName}`, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store' }); return res.end(bytes);
    }
    if (pathname === '/api/notifications' && req.method === 'GET') {
      const user = validateUser(req, res); if (!user) return;
      const state = await readState(user.tenantId); const items = state.notifications.filter(item => item.userId === user.id).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
      return json(res, 200, { items, unread: items.filter(item => !item.readAt).length });
    }
    if (pathname.startsWith('/api/notifications/') && req.method === 'PATCH') {
      const user = validateUser(req, res); if (!user) return;
      return await withStateLock(async () => { const id = pathname.slice('/api/notifications/'.length); const state = await readState(user.tenantId); const item = state.notifications.find(x => x.id === id && x.userId === user.id); if (!item) return json(res, 404, { error: 'Bildirim bulunamadı.' }); item.readAt ||= new Date().toISOString(); await saveState(state,user.tenantId); return json(res,200,{ok:true}); });
    }
    if (pathname === '/api/state' && req.method === 'GET') {
      const user = validateUser(req, res); if (!user) return;
      let state = await readState(user.tenantId);
      const needsRouting = value => value.orders.some(order => { const flow=orderStageFlows[order.type]||orderStageFlows.F;const key=orderDepartmentKey(order.stage);return !order.currentHandoffId&&flow.includes(order.stage)&&Boolean(key)&&value.departments.some(department=>department.id===key); });
      if (needsRouting(state)) state = await withStateLock(async () => {
        const latest = await readState(user.tenantId); let changed = false;
        for (const order of latest.orders) if (!order.currentHandoffId && order.stage !== 'Tamamlandı') if (routeOrderStage(latest,user,order,{notify:true})) changed = true;
        if (changed) await saveState(latest,user.tenantId);
        return latest;
      }, user.tenantId);
      const visible=scopeStateForUser(state,user);visible.notifications=[];visible.emailSettings={configured:Boolean(state.emailSettings?.host),fromName:state.emailSettings?.fromName||'',fromAddress:state.emailSettings?.fromAddress||''};return json(res,200,visible);
    }
    if (pathname === '/api/accounting/accounts' && req.method === 'POST') {
      const user = validateUser(req, res, ['manager','accounting_manager']); if (!user) return;
      return await withStateLock(async () => {
        const body = await readBody(req); const state = await readState(user.tenantId);
        const name = String(body.name || '').trim(); const kind = body.kind === 'Banka' ? 'Banka' : body.kind === 'Kasa' ? 'Kasa' : '';
        if (!name || !kind) return json(res, 400, { error: 'Hesap adı ve türü zorunludur.' });
        if (state.financeAccounts.some(x => x.name.toLocaleLowerCase('tr-TR') === name.toLocaleLowerCase('tr-TR'))) return json(res, 409, { error: 'Bu hesap adı zaten kayıtlı.' });
        const account = { id: randomUUID(), name, kind, currency: String(body.currency || 'TRY'), bank: String(body.bank || ''), iban: String(body.iban || ''), openingBalance: Number(body.openingBalance || 0), active: true, createdAt: new Date().toISOString(), createdBy: user.name };
        if (!Number.isFinite(account.openingBalance)) return json(res, 400, { error: 'Açılış bakiyesi geçersiz.' });
        state.financeAccounts.push(account); state.auditLog.unshift({ id: randomUUID(), action: 'Finans hesabı oluşturuldu', detail: `${kind} · ${name}`, user: user.name, at: account.createdAt });
        await saveState(state, user.tenantId); return json(res, 201, { account });
      });
    }
    if (pathname === '/api/accounting/entries' && req.method === 'POST') {
      const user = validateUser(req, res, ['manager','accounting_manager','accounting_staff']); if (!user) return;
      return await withStateLock(async () => {
        const body = await readBody(req); const state = await readState(user.tenantId); const now = new Date().toISOString();
        const amount = Number(body.amount); const date = String(body.date || now.slice(0, 10)); const dueDate = String(body.dueDate || '');
        const allowed = ['Tahsilat', 'Ödeme', 'Gelir', 'Gider', 'Müşteri avansı', 'Tedarikçi avansı', 'Cari borç', 'Cari alacak'];
        const account = state.financeAccounts.find(x => x.id === body.accountId && x.active !== false);
        if (!allowed.includes(body.type) || !(amount > 0) || !Number.isFinite(amount) || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !account) return json(res, 400, { error: 'İşlem türü, tutar, tarih ve aktif kasa/banka hesabı zorunludur.' });
        const party = String(body.party || '').trim(); const reference = String(body.reference || '').trim();
        if (!party) return json(res, 400, { error: 'Cari hesap adı zorunludur.' });
        if (reference && state.financeEntries.some(x => x.reference === reference && x.type === body.type && x.amount === amount)) return json(res, 409, { error: 'Bu referans ve tutarla aynı türde bir kayıt zaten bulunuyor.' });
        const entry = { id: randomUUID(), paymentId: randomUUID(), type: body.type, direction: ['Tahsilat','Gelir','Müşteri avansı','Cari alacak'].includes(body.type) ? 'Giriş' : 'Çıkış', party, customer: ['Tahsilat','Gelir','Müşteri avansı','Cari alacak'].includes(body.type) ? party : '', supplier: ['Ödeme','Gider','Tedarikçi avansı','Cari borç'].includes(body.type) ? party : '', category: String(body.category || ''), amount, date, dueDate, accountId: account.id, accountName: account.name, orderId: String(body.orderId || ''), project: String(body.project || ''), reference, description: String(body.description || ''), currency: account.currency || 'TRY', user: user.name, createdAt: now, status: 'Onaylandı' };
        state.financeEntries.unshift(entry); state.auditLog.unshift({ id: randomUUID(), action: 'Ön muhasebe hareketi kaydedildi', detail: `${entry.type} · ${party} · ${amount} ${entry.currency}`, user: user.name, at: now });
        await saveState(state, user.tenantId); return json(res, 201, { entry });
      });
    }
    if (pathname === '/api/accounting/documents' && req.method === 'POST') {
      const user = validateUser(req, res, ['manager','accounting_manager','accounting_staff']); if (!user) return;
      return await withStateLock(async () => {
        const body = await readBody(req); const state = await readState(user.tenantId); const now = new Date().toISOString();
        const types = ['Satış faturası','Alış faturası','Satış irsaliyesi','Alış irsaliyesi','İade faturası','Fiyat farkı faturası','Hakediş faturası','Makbuz','Diğer'];
        const number = String(body.number || '').trim(); const party = String(body.party || '').trim(); const total = Number(body.total); const net = Number(body.net || 0); const tax = Number(body.tax || 0); const file = body.file;
        if (!types.includes(body.type) || !number || !party || !(total > 0) || !Number.isFinite(total) || !file?.id || !/^\d{4}-\d{2}-\d{2}$/.test(String(body.date||''))) return json(res,400,{error:'Belge türü, numarası, cari, tarih, tutar ve belge dosyası zorunludur.'});
        if (Math.abs(net + tax - total) > 0.02) return json(res,400,{error:'Vergi hariç tutar ile vergi toplamı, vergi dahil tutara eşit olmalıdır.'});
        if (state.financeDocuments.some(x=>x.type===body.type&&x.number.toLocaleLowerCase('tr-TR')===number.toLocaleLowerCase('tr-TR')&&x.party.toLocaleLowerCase('tr-TR')===party.toLocaleLowerCase('tr-TR'))) return json(res,409,{error:'Aynı cari hesapta bu belge türü ve numarası zaten kayıtlı.'});
        try { await fs.access(path.join(dataDir,'uploads',`${file.id}.bin`)); } catch { return json(res,400,{error:'Belge dosyası yüklenemedi.'}); }
        const doc = { id:randomUUID(), type:body.type, number, party, date:String(body.date), dueDate:String(body.dueDate||''), orderId:String(body.orderId||''), description:String(body.description||''), quantity:Number(body.quantity||0), unitPrice:Number(body.unitPrice||0), discount:Number(body.discount||0), net, tax, total, currency:String(body.currency||'TRY'), paymentStatus:String(body.paymentStatus||'Ödenmedi'), file:{id:file.id,name:String(file.name).slice(0,180),type:String(file.type||'application/octet-stream').slice(0,120),size:Number(file.size)||0}, createdAt:now, createdBy:user.name };
        state.financeDocuments.unshift(doc); state.auditLog.unshift({id:randomUUID(),action:'Fatura/irsaliye belgesi kaydedildi',detail:`${doc.type} · ${doc.number} · ${party}`,user:user.name,at:now});
        await saveState(state,user.tenantId); return json(res,201,{document:doc});
      });
    }
    if (pathname === '/api/accounting/bank-statements' && req.method === 'POST') {
      const user = validateUser(req, res, ['manager','accounting_manager','accounting_staff']); if (!user) return;
      return await withStateLock(async () => {
        const body=await readBody(req,2_000_000);const state=await readState(user.tenantId);const account=state.financeAccounts.find(x=>x.id===body.accountId&&x.kind==='Banka');const rows=Array.isArray(body.rows)?body.rows:[];
        if(!account||!rows.length||rows.length>5000)return json(res,400,{error:'Banka hesabı seçin ve en fazla 5.000 ekstre satırı yükleyin.'});
        const seen=new Set(state.bankStatementRows.map(x=>`${x.accountId}|${x.date}|${x.reference}|${x.amount}|${x.direction}`));let added=0;const now=new Date().toISOString();
        for(const item of rows){const date=String(item.date||'');const amount=Number(item.amount);const direction=item.direction==='Giriş'?'Giriş':item.direction==='Çıkış'?'Çıkış':'';if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!(amount>0)||!Number.isFinite(amount)||!direction)continue;const reference=String(item.reference||'').slice(0,180);const key=`${account.id}|${date}|${reference}|${amount}|${direction}`;if(seen.has(key))continue;seen.add(key);state.bankStatementRows.unshift({id:randomUUID(),accountId:account.id,accountName:account.name,date,description:String(item.description||'').slice(0,500),reference,amount,direction,balance:Number.isFinite(Number(item.balance))?Number(item.balance):null,matchedEntryId:'',importedAt:now,importedBy:user.name});added++;}
        state.auditLog.unshift({id:randomUUID(),action:'Banka ekstresi içe aktarıldı',detail:`${account.name} · ${added} yeni satır`,user:user.name,at:now});await saveState(state,user.tenantId);return json(res,201,{added,duplicates:rows.length-added});
      });
    }
    if (pathname.startsWith('/api/accounting/bank-statements/') && req.method === 'POST') {
      const user=validateUser(req,res,['manager','accounting_manager','accounting_staff']);if(!user)return;
      return await withStateLock(async()=>{const id=pathname.slice('/api/accounting/bank-statements/'.length);const body=await readBody(req);const state=await readState(user.tenantId);const row=state.bankStatementRows.find(x=>x.id===id);const entry=state.financeEntries.find(x=>x.id===body.entryId);if(!row||!entry)return json(res,404,{error:'Ekstre satırı veya finans hareketi bulunamadı.'});if(row.matchedEntryId)return json(res,409,{error:'Ekstre satırı zaten eşleştirilmiş.'});if(Number(entry.amount)!==Number(row.amount)||entry.date!==row.date||entry.direction!==row.direction)return json(res,400,{error:'Tarih, tutar ve yön birebir uyuşmadan eşleştirme yapılamaz.'});if(state.bankStatementRows.some(x=>x.matchedEntryId===entry.id))return json(res,409,{error:'Bu finans hareketi başka bir ekstre satırına bağlanmış.'});row.matchedEntryId=entry.id;row.matchedAt=new Date().toISOString();row.matchedBy=user.name;state.auditLog.unshift({id:randomUUID(),action:'Banka ekstresi satırı eşleştirildi',detail:`${row.accountName} · ${row.date} · ${row.amount}`,user:user.name,at:row.matchedAt});await saveState(state,user.tenantId);return json(res,200,{ok:true});});
    }
    if (pathname === '/api/accounting/operations' && req.method === 'POST') {
      const user=validateUser(req,res,['manager','accounting_manager','accounting_staff']);if(!user)return;
      return await withStateLock(async()=>{const body=await readBody(req);const state=await readState(user.tenantId);const types=['POS Tahsilatı','Çek / Senet','Hakediş','Teminat Mektubu','Taşeron Hakedişi','Nakliye / Saha Masrafı','Personel Masrafı','Proje Maliyeti','Cari Mutabakatı'];const type=String(body.type||'');const amount=Number(body.amount||0);const now=new Date().toISOString();if(!types.includes(type))return json(res,400,{error:'Geçerli bir finans süreci seçin.'});if(type!=='Cari Mutabakatı'&&!(amount>0))return json(res,400,{error:'Tutar sıfırdan büyük olmalıdır.'});if(body.dueDate&&!/^\d{4}-\d{2}-\d{2}$/.test(body.dueDate))return json(res,400,{error:'Vade tarihi geçersiz.'});if(body.orderId&&!state.orders.some(x=>x.id===body.orderId))return json(res,400,{error:'Bağlı sipariş bulunamadı.'});
        const statuses=type==='Çek / Senet'?['Teslim Alındı','Portföyde','Bankaya Tahsile Verildi','Ciro Edildi','Tahsil Edildi','Karşılıksız/Ödenmedi','İade Edildi','İptal Edildi']:type==='Teminat Mektubu'?['Aktif','Uzatma Bekliyor','İade Edildi','İptal Edildi','Nakde Çevrildi']:type==='Hakediş'||type==='Taşeron Hakedişi'?['Taslak','Kontrol Bekliyor','Yönetici Onayı','Muhasebe Kontrolü','Onaylandı','Faturalandı','Ödendi','Reddedildi']:type==='Cari Mutabakatı'?['Hazırlanıyor','Gönderime Hazır','Gönderildi','Yanıt Bekliyor','Mutabık','Fark Bildirildi','Düzeltme Gerekiyor','Tamamlandı']:type==='Personel Masrafı'?['Taslak','Onay Bekliyor','Onaylandı','Ödendi','Reddedildi']:type==='POS Tahsilatı'?['Bekliyor','Blokede','Bankaya Geçti','İptal Edildi']:['Taslak','Onay Bekliyor','Onaylandı','Ödendi','İptal Edildi'];
        const fee=Number(body.fee||0);if(!Number.isFinite(fee)||fee<0||fee>amount&&type==='POS Tahsilatı')return json(res,400,{error:'Komisyon/masraf tutarı geçersiz.'});const operation={id:randomUUID(),type,party:String(body.party||'').trim(),project:String(body.project||''),orderId:String(body.orderId||''),category:String(body.category||''),reference:String(body.reference||''),date:String(body.date||now.slice(0,10)),dueDate:String(body.dueDate||''),amount:Number.isFinite(amount)?amount:0,fee,net:amount-fee,currency:String(body.currency||'TRY'),instrumentType:String(body.instrumentType||''),bank:String(body.bank||''),issuer:String(body.issuer||''),expiryDate:String(body.expiryDate||''),commissionRate:Number(body.commissionRate||0),periodStart:String(body.periodStart||''),periodEnd:String(body.periodEnd||''),workDescription:String(body.workDescription||''),description:String(body.description||''),status:statuses[0],allowedStatuses:statuses,history:[{status:statuses[0],user:user.name,at:now,note:'Kayıt oluşturuldu'}],createdBy:user.name,createdAt:now};
        if(type==='Cari Mutabakatı'&&(!operation.party||!operation.periodStart||!operation.periodEnd))return json(res,400,{error:'Cari ve mutabakat dönem aralığı zorunludur.'});if(type==='Teminat Mektubu'&&!operation.expiryDate)return json(res,400,{error:'Teminat bitiş tarihi zorunludur.'});
        state.financeOperations.unshift(operation);state.auditLog.unshift({id:randomUUID(),action:'Ön muhasebe süreci oluşturuldu',detail:`${type} · ${operation.party||operation.project||operation.reference||'Kaydedildi'}`,user:user.name,at:now});await saveState(state,user.tenantId);return json(res,201,{operation});});
    }
    if (pathname === '/api/stock/warehouses' && req.method === 'POST') {
      const user=validateUser(req,res,['manager','warehouse_manager']);if(!user)return;return await withStateLock(async()=>{const body=await readBody(req);const state=await readState(user.tenantId);const name=String(body.name||'').trim();if(!name)return json(res,400,{error:'Depo adı zorunludur.'});if(state.stockWarehouses.some(x=>x.name.toLocaleLowerCase('tr-TR')===name.toLocaleLowerCase('tr-TR')))return json(res,409,{error:'Bu depo zaten tanımlı.'});const warehouse={id:randomUUID(),name,active:true,createdAt:new Date().toISOString(),createdBy:user.name};state.stockWarehouses.push(warehouse);state.auditLog.unshift({id:randomUUID(),action:'Depo oluşturuldu',detail:name,user:user.name,at:warehouse.createdAt});await saveState(state,user.tenantId);return json(res,201,{warehouse});});
    }
    if (pathname === '/api/stock/reservations' && req.method === 'POST') {
      const user=validateUser(req,res,['manager','purchasing','sales_manager','production_manager','production_planner','warehouse_manager','warehouse_staff']);if(!user)return;return await withStateLock(async()=>{const body=await readBody(req);const state=await readState(user.tenantId);const material=state.materials.find(x=>x.id===body.materialId);const order=state.orders.find(x=>x.id===body.orderId);const warehouse=state.stockWarehouses.find(x=>x.id===body.warehouseId&&x.active!==false);const quantity=Number(body.quantity);if(!material||!order||!warehouse||!(quantity>0)||!Number.isFinite(quantity))return json(res,400,{error:'Malzeme, sipariş, depo ve geçerli miktar zorunludur.'});const physical=state.stockMovements.filter(x=>x.materialId===material.id&&(x.warehouseId||'warehouse-main')===warehouse.id).reduce((s,x)=>s+Number(x.quantity||0),0);const reserved=state.stockReservations.filter(x=>x.materialId===material.id&&x.warehouseId===warehouse.id&&x.status==='Rezerve').reduce((s,x)=>s+Number(x.quantity),0);if(quantity>physical-reserved)return json(res,409,{error:`Kullanılabilir stok yetersiz. Fiziki: ${physical}, rezerve: ${reserved}, kullanılabilir: ${physical-reserved}.`});const now=new Date().toISOString();const reservation={id:randomUUID(),materialId:material.id,materialCode:material.code,materialName:material.name,warehouseId:warehouse.id,warehouseName:warehouse.name,orderId:order.id,orderNumber:order.number,quantity,unit:material.unit,status:'Rezerve',createdAt:now,createdBy:user.name};state.stockReservations.unshift(reservation);state.auditLog.unshift({id:randomUUID(),action:'Stok rezerve edildi',detail:`${order.number} · ${material.code} · ${quantity} ${material.unit}`,user:user.name,at:now});await saveState(state,user.tenantId);return json(res,201,{reservation});});
    }
    if (pathname.startsWith('/api/stock/reservations/') && req.method === 'POST') {
      const user=validateUser(req,res,['manager','purchasing','production_manager','production_lead','production_staff','warehouse_manager','warehouse_staff']);if(!user)return;return await withStateLock(async()=>{const id=pathname.slice('/api/stock/reservations/'.length);const body=await readBody(req);const state=await readState(user.tenantId);const reservation=state.stockReservations.find(x=>x.id===id);if(!reservation||reservation.status!=='Rezerve')return json(res,409,{error:'Aktif stok rezervasyonu bulunamadı.'});const now=new Date().toISOString();if(body.action==='release'){reservation.status='Serbest Bırakıldı';reservation.closedAt=now;}else if(body.action==='issue'){const material=state.materials.find(x=>x.id===reservation.materialId);const physical=state.stockMovements.filter(x=>x.materialId===reservation.materialId&&(x.warehouseId||'warehouse-main')===reservation.warehouseId).reduce((s,x)=>s+Number(x.quantity||0),0);if(!material||physical<reservation.quantity)return json(res,409,{error:'Fiili stok rezervasyonu karşılamıyor.'});state.stockMovements.unshift({id:randomUUID(),materialId:reservation.materialId,materialCode:reservation.materialCode,materialName:reservation.materialName,warehouseId:reservation.warehouseId,warehouseName:reservation.warehouseName,quantity:-reservation.quantity,unit:reservation.unit,orderId:reservation.orderId,date:now.slice(0,10),movementType:'Üretime çıkış',user:user.name,createdAt:now,reservationId:reservation.id});reservation.status='Fiili Çıkış';reservation.closedAt=now;}else return json(res,400,{error:'İşlem release veya issue olmalıdır.'});state.auditLog.unshift({id:randomUUID(),action:body.action==='issue'?'Rezerve stok üretime çıkarıldı':'Stok rezervasyonu serbest bırakıldı',detail:`${reservation.orderNumber} · ${reservation.materialCode} · ${reservation.quantity} ${reservation.unit}`,user:user.name,at:now});await saveState(state,user.tenantId);return json(res,200,{reservation});});
    }
    if (pathname.startsWith('/api/accounting/operations/') && req.method === 'POST') {
      const user=validateUser(req,res,['manager','accounting_manager','accounting_staff']);if(!user)return;return await withStateLock(async()=>{const id=pathname.slice('/api/accounting/operations/'.length);const body=await readBody(req);const state=await readState(user.tenantId);const record=state.financeOperations.find(x=>x.id===id);if(!record)return json(res,404,{error:'Süreç kaydı bulunamadı.'});if(!record.allowedStatuses.includes(body.status)||record.status===body.status)return json(res,400,{error:'Bu durum geçişi geçersiz.'});const now=new Date().toISOString();record.status=body.status;record.history.push({status:body.status,user:user.name,at:now,note:String(body.note||'')});state.auditLog.unshift({id:randomUUID(),action:'Ön muhasebe süreci güncellendi',detail:`${record.type} · ${record.reference||record.party||record.project||record.id} · ${record.status}`,user:user.name,at:now});await saveState(state,user.tenantId);return json(res,200,{operation:record});});
    }
    if (pathname === '/api/state' && req.method === 'PUT') {
      const user = validateUser(req, res); if (!user) return;
      return await withStateLock(async () => {
      const state = await readBody(req);
      const stateArrays = ['leads', 'quotes', 'orders', 'tasks', 'activity', 'materials', 'materialOrders', 'materialRequests', 'stockMovements', 'stockWarehouses', 'stockReservations', 'financeEntries', 'financeAccounts', 'financeDocuments', 'bankStatementRows', 'financeOperations', 'auditLog', 'departments', 'handoffs', 'slaPolicies', 'notifications', 'emailQueue'];
      if (!state || !stateArrays.every(k => Array.isArray(state[k]))) throw new Error('Geçersiz uygulama verisi');
      if (stateArrays.some(k => hasDuplicateIds(state[k]))) return json(res, 409, { error: 'Kayıt kimlikleri benzersiz olmalıdır.' });
      const previous = await readState(user.tenantId);
      if (((user.roles||[]).includes('sales_rep')||(!(user.roles||[]).length&&user.role==='employee')) && !['manager','purchasing'].includes(user.role)) { const owned=new Set(previous.orders.filter(x=>x.owner===user.name).map(x=>x.id)); state.orders=[...state.orders,...previous.orders.filter(x=>!owned.has(x.id))]; }
      if (((user.roles||[]).includes('sales_rep')||(!(user.roles||[]).length&&user.role==='employee')) && !['manager','purchasing'].includes(user.role)) for(const oldOrder of previous.orders){const nextOrder=state.orders.find(x=>x.id===oldOrder.id);if(!nextOrder)return json(res,403,{error:'Satış temsilcisi mevcut sipariş kayıtlarını silemez.'});if(!same(oldOrder,nextOrder))return json(res,403,{error:'Mevcut siparişler yalnızca ilgili iş akışı üzerinden güncellenebilir.'});}
      const modules=new Set(publicUser(user).modules);const preserve=(keys,allowed)=>{if(!allowed)for(const key of keys)state[key]=previous[key]||[];};
      preserve(['leads'],modules.has('crm'));preserve(['quotes'],modules.has('quotes'));preserve(['orders'],modules.has('orders')||modules.has('production')||modules.has('shipping'));preserve(['tasks','activity'],modules.has('crm')||modules.has('workflow'));preserve(['materials'],modules.has('stock')||modules.has('material-orders')||modules.has('material-prices'));preserve(['materialOrders'],modules.has('material-orders'));preserve(['materialRequests'],modules.has('material-requests'));preserve(['stockMovements','stockWarehouses','stockReservations'],modules.has('stock'));preserve(['financeEntries','financeAccounts','financeDocuments','bankStatementRows','financeOperations'],modules.has('finance'));
      state.departments = previous.departments; state.handoffs = previous.handoffs; state.slaPolicies = previous.slaPolicies; state.notifications = previous.notifications; state.emailQueue = previous.emailQueue; state.emailSettings = previous.emailSettings;
      if (!modules.has('material-requests')) state.materialRequests = previous.materialRequests || [];
      if (modules.has('material-requests')) { const oldRequests=previous.materialRequests||[]; for (const old of oldRequests) { const next=state.materialRequests.find(x=>x.id===old.id); if (!next) return json(res,409,{error:'Malzeme talepleri silinemez.'}); const oldContent={...old};delete oldContent.status;delete oldContent.history;const nextContent={...next};delete nextContent.status;delete nextContent.history;if(!same(oldContent,nextContent))return json(res,409,{error:'Mevcut malzeme talebi içeriği değiştirilemez.'});if (!hasAppendOnly(old.history||[],next.history||[])) return json(res,409,{error:'Talep geçmişi değiştirilemez.'});if(next.status!==old.status){if(!['manager','purchasing'].includes(user.role))return json(res,403,{error:'Talep durumunu yalnızca yönetici veya satın alma güncelleyebilir.'});if(!['Onaylandı','Reddedildi','Siparişe Aktarıldı'].includes(next.status))return json(res,400,{error:'Talep durumu geçersiz.'});} } for(const request of state.materialRequests.filter(x=>!oldRequests.some(old=>old.id===x.id)))if(request.status!=='Beklemede'||request.requestedBy!==user.name||!Array.isArray(request.items)||!request.items.length)return json(res,400,{error:'Yeni talep kullanıcı tarafından Beklemede durumunda oluşturulmalıdır.'}); }
      if (!same(previous.financeAccounts || [], state.financeAccounts) || !same(previous.financeDocuments || [], state.financeDocuments) || !same(previous.bankStatementRows || [], state.bankStatementRows) || !same(previous.financeOperations || [], state.financeOperations) || !same(previous.stockWarehouses || [], state.stockWarehouses) || !same(previous.stockReservations || [], state.stockReservations)) return json(res, 409, { error: 'Finans ve stok kayıtları kendi işlem akışlarından güncellenmelidir.' });
      if (user.role === 'purchasing' && !['leads','quotes','orders','tasks','activity'].every(k => same(previous[k] || [], state[k] || []))) return json(res, 403, { error: 'Satın alma hesabı CRM ve satış kayıtlarını değiştiremez.' });
      const previousOrders = new Map(previous.orders.map(order => [order.id, order]));
      for (const order of state.orders) {
        const old = previousOrders.get(order.id);
        if (old && old.stage !== order.stage) return json(res, 409, { error: 'Sipariş aşaması yalnızca departman süreci tamamlandığında ilerletilebilir.' });
        if (!old && order.stage !== 'Tamamlandı' && !routeOrderStage(state, user, order)) return json(res, 400, { error: `${order.number || 'Sipariş'} için sorumlu departman bulunamadı.` });
      }
      const oldMaterials = previous.materials || []; const nextMaterials = state.materials;
      if (nextMaterials.length < oldMaterials.length || oldMaterials.some((m, i) => nextMaterials[i]?.id !== m.id)) return json(res, 409, { error: 'Malzeme kayıtları silinemez veya sıraları değiştirilemez.' });
      const oldCodes = new Set(oldMaterials.map(m => m.code)); const maxCode = oldMaterials.reduce((n, m) => Math.max(n, Number(m.code?.match(/\d+$/)?.[0] || 0)), 0);
      for (let i = 0; i < nextMaterials.length; i++) {
        const m = nextMaterials[i]; const old = oldMaterials[i];
        if (old && (m.code !== old.code || !same(m.priceHistory || [], old.priceHistory || []))) return json(res, 409, { error: 'Malzeme kodu ve alış geçmişi değiştirilemez.' });
        if (!old && (m.code !== `MAL-${String(maxCode + (i - oldMaterials.length) + 1).padStart(6, '0')}` || oldCodes.has(m.code))) return json(res, 409, { error: 'Yeni malzeme kodu sıralı ve benzersiz olmalıdır.' });
      }
      const oldOrders = previous.materialOrders || []; const oldOrderById = new Map(oldOrders.map(o => [o.id, o]));
      for (const old of oldOrders) {
        const next = state.materialOrders.find(o => o.id === old.id);
        if (!next) return json(res, 409, { error: 'Malzeme sipariş kayıtları silinemez.' });
        if (['Malzeme Geldi', 'Kısmi Teslimat'].includes(next.status) && next.status !== old.status) return json(res, 409, { error: 'Teslimat durumları yalnızca teslim alma işlemiyle güncellenebilir.' });
        if (next.number !== old.number || next.supplier !== old.supplier || next.orderDate !== old.orderDate || next.orderedBy !== old.orderedBy || !same(next.items.map(({materialId,materialCode,materialName,quantity,unit,unitPrice,vatRate,vatIncluded,id})=>({materialId,materialCode,materialName,quantity,unit,unitPrice,vatRate,vatIncluded,id})), old.items.map(({materialId,materialCode,materialName,quantity,unit,unitPrice,vatRate,vatIncluded,id})=>({materialId,materialCode,materialName,quantity,unit,unitPrice,vatRate,vatIncluded,id}))) || !hasAppendOnly(old.statusHistory || [], next.statusHistory || []) || !hasAppendOnly(old.notes || [], next.notes || []) || !same(old.paymentHistory || [], next.paymentHistory || []) || old.paidAmount !== next.paidAmount || old.paymentStatus !== next.paymentStatus || !same(old.items.map(x=>({received:x.received||0,receipts:x.receipts||[]})), next.items.map(x=>({received:x.received||0,receipts:x.receipts||[]})))) return json(res, 409, { error: 'Sipariş ticari geçmişi yalnızca ilgili işlem akışından güncellenebilir.' });
      }
      if (state.materialOrders.some(o => !oldOrderById.has(o.id) && ['Malzeme Geldi', 'Kısmi Teslimat'].includes(o.status))) return json(res, 400, { error: 'Yeni sipariş teslimat durumuyla açılamaz.' });
      if (!same(previous.stockMovements || [], state.stockMovements) || !same(previous.financeEntries || [], state.financeEntries)) return json(res, 409, { error: 'Stok ve finans kayıtları teslimat ve ödeme işlemlerinden oluşturulmalıdır.' });
      if (!(previous.auditLog || []).every(x => state.auditLog.some(y => y.id === x.id && same(x, y)))) return json(res, 409, { error: 'Denetim geçmişi silinemez veya değiştirilemez.' });
      for (const order of state.materialOrders) for (const line of order.items || []) if (!state.materials.some(m => m.id === line.materialId && m.code === line.materialCode)) return json(res, 400, { error: 'Sipariş kalemi tanımlı bir malzemeyle eşleşmelidir.' });
      appendNotifications(state, user, stateEvents(previous, state));
      await saveState(state, user.tenantId);
      return json(res, 200, { ok: true });
      });
    }
    if (pathname === '/api/material-receipts' && req.method === 'POST') {
      const user = validateUser(req, res, ['manager', 'purchasing','warehouse_manager','warehouse_staff']); if (!user) return;
      return await withStateLock(async () => {
      const body = await readBody(req); const state = await readState(user.tenantId);
      const order = state.materialOrders.find(x => x.id === body.orderId); const line = order?.items.find(x => x.id === body.lineId);
      if (!order || !line || ['İptal Edildi', 'Malzeme Geldi'].includes(order.status)) return json(res, 409, { error: 'Bu siparişe teslimat eklenemiyor.' });
      const warehouseId=String(body.warehouseId||'warehouse-main');const warehouse=state.stockWarehouses.find(x=>x.id===warehouseId&&x.active!==false);if(!warehouse)return json(res,400,{error:'Aktif depo seçilmelidir.'});
      const qty = Number(body.quantity); const price = Number(body.unitPrice);
      if (!(qty > 0) || !Number.isFinite(price) || price < 0 || qty > Number(line.quantity) - Number(line.received || 0)) return json(res, 400, { error: 'Teslimat miktarı geçersiz veya sipariş miktarını aşıyor.' });
      const receiptId = body.id || randomUUID(); if (state.stockMovements.some(x => x.receiptId === receiptId)) return json(res, 409, { error: 'Bu teslimat daha önce kaydedilmiş.' });
      const now = new Date().toISOString();
      const receipt = { id: receiptId, receiptId, orderId: order.id, lineId: line.id, materialId: line.materialId, materialCode: line.materialCode, materialName: line.materialName, warehouseId:warehouse.id,warehouseName:warehouse.name, quantity: qty, unit: line.unit, unitPrice: price, vatRate: Number(line.vatRate || 0), vatIncluded: Boolean(line.vatIncluded), document: String(body.document || ''), date: body.date || now.slice(0, 10), user: user.name, createdAt: now };
      line.received = Number(line.received || 0) + qty; line.receipts = [...(line.receipts || []), receipt];
      const material = state.materials.find(x => x.id === line.materialId);
      if (material) material.priceHistory = [...(material.priceHistory || []), { receiptId, orderId: order.id, supplier: order.supplier, date: receipt.date, unitPrice: price, quantity: qty, document: receipt.document, createdAt: now }];
      const allReceived = order.items.every(x => Number(x.received || 0) >= Number(x.quantity));
      const previous = order.status; order.status = allReceived ? 'Malzeme Geldi' : 'Kısmi Teslimat';
      order.statusHistory = [...(order.statusHistory || []), { previous, status: order.status, user: user.name, at: now, note: `${qty} ${line.unit} teslim alındı${receipt.document ? ` · ${receipt.document}` : ''}` }];
      state.stockMovements = [{ id: randomUUID(), receiptId, materialId: line.materialId, materialCode: line.materialCode, materialName: line.materialName, warehouseId:warehouse.id,warehouseName:warehouse.name, quantity: qty, unit: line.unit, supplier: order.supplier, orderId: order.id, document: receipt.document, date: receipt.date, user: user.name, createdAt: now }, ...state.stockMovements];
      state.auditLog = [{ id: randomUUID(), action: 'Malzeme teslim alındı', detail: `${line.materialName} · ${qty} ${line.unit}`, user: user.name, at: now }, ...state.auditLog];
      await saveState(state, user.tenantId); return json(res, 201, { ok: true, order, receipt });
      });
    }
    if (pathname === '/api/material-payments' && req.method === 'POST') {
      const user = validateUser(req, res, ['manager', 'purchasing','accounting_manager','accounting_staff']); if (!user) return;
      return await withStateLock(async () => {
      const body = await readBody(req); const state = await readState(user.tenantId); const order = state.materialOrders.find(x => x.id === body.orderId);
      const amount = Number(body.amount); const paymentId = body.id || randomUUID();
      if (!order || order.status === 'İptal Edildi' || !(amount > 0) || !Number.isFinite(amount)) return json(res, 400, { error: 'Ödeme bilgisi geçersiz.' });
      if (state.financeEntries.some(x => x.paymentId === paymentId)) return json(res, 409, { error: 'Bu ödeme finans kayıtlarına daha önce işlendi.' });
      const total = order.items.reduce((sum, line) => { const receipts = line.receipts || []; const received = receipts.reduce((a, r) => a + Number(r.quantity) * Number(r.unitPrice), 0); const receivedQty = receipts.reduce((a, r) => a + Number(r.quantity), 0); const base = received + Math.max(0, Number(line.quantity) - receivedQty) * Number(line.unitPrice); return sum + base * (line.vatIncluded ? 1 : 1 + Number(line.vatRate || 0) / 100); }, 0);
      if (amount > total - Number(order.paidAmount || 0) + 0.005) return json(res, 400, { error: 'Ödeme kalan borçtan fazla olamaz.' });
      const now = new Date().toISOString(); const previous = order.paymentStatus || 'Ödeme Bekliyor'; order.paidAmount = Number(order.paidAmount || 0) + amount; order.paymentStatus = order.paidAmount >= total - 0.005 ? 'Ödendi' : 'Kısmi Ödeme Yapıldı';
      order.paymentHistory = [...(order.paymentHistory || []), { id: paymentId, amount, date: body.date || now.slice(0, 10), reference: String(body.reference || ''), user: user.name, at: now, previous, status: order.paymentStatus }];
      state.financeEntries = [{ id: randomUUID(), paymentId, type: 'Tedarikçi ödemesi', orderId: order.id, supplier: order.supplier, amount, date: body.date || now.slice(0, 10), reference: String(body.reference || ''), user: user.name, createdAt: now }, ...state.financeEntries];
      state.auditLog = [{ id: randomUUID(), action: 'Tedarikçi ödemesi kaydedildi', detail: `${order.number} · ${amount.toLocaleString('tr-TR')} ₺`, user: user.name, at: now }, ...state.auditLog];
      await saveState(state, user.tenantId); return json(res, 201, { ok: true, order });
      });
    }
    if (pathname === '/api/material-payment-adjustments' && req.method === 'POST') {
      const user = validateUser(req, res, ['manager', 'purchasing','accounting_manager','accounting_staff']); if (!user) return;
      return await withStateLock(async () => {
      const body = await readBody(req); const state = await readState(user.tenantId); const order = state.materialOrders.find(x => x.id === body.orderId);
      const amount = Number(body.amount); const adjustmentId = body.id || randomUUID();
      if (!order || !(amount > 0) || amount > Number(order.paidAmount || 0) || state.financeEntries.some(x => x.paymentId === adjustmentId)) return json(res, 400, { error: 'İade/mahsup tutarı geçersiz veya daha önce işlendi.' });
      const now = new Date().toISOString(); const previous = order.paymentStatus; order.paidAmount = Number(order.paidAmount || 0) - amount; order.paymentStatus = 'İptal / İade / Mahsup';
      order.paymentHistory = [...(order.paymentHistory || []), { id: adjustmentId, amount: -amount, date: body.date || now.slice(0, 10), reference: String(body.reference || ''), user: user.name, at: now, previous, status: order.paymentStatus }];
      state.financeEntries = [{ id: randomUUID(), paymentId: adjustmentId, type: 'Tedarikçi iadesi / mahsup', orderId: order.id, supplier: order.supplier, amount: -amount, date: body.date || now.slice(0, 10), reference: String(body.reference || ''), user: user.name, createdAt: now }, ...state.financeEntries];
      state.auditLog = [{ id: randomUUID(), action: 'Tedarikçi iadesi/mahsubu kaydedildi', detail: `${order.number} · ${amount.toLocaleString('tr-TR')} ₺`, user: user.name, at: now }, ...state.auditLog];
      await saveState(state, user.tenantId); return json(res, 201, { ok: true, order });
      });
    }
    if (pathname === '/api/material-price-adjustments' && req.method === 'POST') {
      const user = validateUser(req, res, ['manager','purchasing_manager']); if (!user) return;
      return await withStateLock(async () => {
      const body = await readBody(req); const state = await readState(user.tenantId); const material = state.materials.find(x => x.id === body.materialId); const price = Number(body.unitPrice);
      if (!material || !(price >= 0) || !String(body.reason || '').trim()) return json(res, 400, { error: 'Malzeme, fiyat ve düzeltme gerekçesi zorunludur.' });
      const now = new Date().toISOString(); const record = { receiptId: randomUUID(), manual: true, materialId: material.id, supplier: String(body.supplier || 'Manuel düzeltme'), date: body.date || now.slice(0, 10), unitPrice: price, quantity: 0, document: String(body.document || ''), reason: String(body.reason).trim(), createdAt: now, user: user.name };
      material.priceHistory = [...(material.priceHistory || []), record];
      state.auditLog = [{ id: randomUUID(), action: 'Malzeme alış fiyatı düzeltildi', detail: `${material.code} · ${price.toLocaleString('tr-TR')} ₺ · ${record.reason}`, user: user.name, at: now }, ...state.auditLog];
      await saveState(state, user.tenantId); return json(res, 201, { ok: true, material });
      });
    }
    if (pathname.startsWith('/api/')) { res.writeHead(404, headers); return res.end(JSON.stringify({ error: 'Bulunamadı' })); }
    const dist = path.join(root, 'dist');
    let urlPath;
    try { urlPath = decodeURIComponent((req.url || '/').split('?')[0]); }
    catch { return json(res, 400, { error: 'Geçersiz URL kodlaması.' }); }
    const requested = path.resolve(dist, `.${urlPath}`);
    if (requested !== dist && !requested.startsWith(`${dist}${path.sep}`)) return json(res, 400, { error: 'Geçersiz dosya yolu.' });
    let file = requested;
    try { if ((await fs.stat(file)).isDirectory()) file = path.join(file, 'index.html'); }
    catch { file = path.join(dist, 'index.html'); }
    const body = await fs.readFile(file);
    const type = mime[path.extname(file)] || 'application/octet-stream';
    const encoding = body.length >= 1024 ? (res._acceptEncoding.includes('br') ? 'br' : res._acceptEncoding.includes('gzip') ? 'gzip' : '') : '';
    if (!encoding) { res.writeHead(200, { 'Content-Type': type }); return res.end(body); }
    const compress = encoding === 'br' ? brotliCallback : gzipCallback;
    return compress(body, encoding === 'br' ? { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } } : {}, (error, compressed) => {
      if (error) { res.writeHead(200, { 'Content-Type': type }); return res.end(body); }
      res.writeHead(200, { 'Content-Type': type, 'Content-Encoding': encoding, Vary: 'Accept-Encoding' }); res.end(compressed);
    });
  } catch (error) {
    const status = error instanceof HttpError ? error.status : error instanceof SyntaxError ? 400 : 500;
    if (status >= 500) logger.error({ err: error, path: pathname }, 'İstek işlenemedi');
    return json(res, status, { error: status >= 500 ? 'Sunucu tarafında beklenmeyen bir hata oluştu.' : error.message });
  }
}));
server.headersTimeout = 15_000;
server.requestTimeout = 30_000;
server.keepAliveTimeout = 5_000;
server.listen(port, '0.0.0.0', () => logger.info({ port }, 'PrefabrikOS API hazır'));
const automationTimer = setInterval(() => processAutomation().catch(error => logger.error({ err: error }, 'Olay kuyruğu işlenemedi')), 15000);
automationTimer.unref();

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'Kapatma sinyali alındı; bağlantılar kapatılıyor');
  clearInterval(automationTimer); clearInterval(authCleanupTimer);
  const forceExit = setTimeout(() => process.exit(1), 10000); forceExit.unref();
  server.close(async () => {
    await Promise.all([writeQueue, ...tenantWriteQueues.values()].map(queue => queue.catch(() => {})));
    clearTimeout(forceExit);
    logger.info({}, 'Sunucu kapatıldı');
    process.exit(0);
  });
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', error => logger.error({ err: error }, 'Yakalanmamış Promise reddi'));
process.on('uncaughtException', error => { logger.fatal({ err: error }, 'Yakalanmamış kritik hata'); shutdown('uncaughtException'); });
