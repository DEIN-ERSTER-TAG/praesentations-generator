require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  findTemplate, findPerson, slugify, extFromDataUrl, renderPresentation,
  generatePassword, injectPasswordGate, checkYoutubeVideos,
} = require('./_lib.js');

const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const VERCEL_TOKEN = process.env.VERCEL_TOKEN;
const REDIS_URL   = process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
// Firmen-Org/-Team (Migration weg vom persönlichen Account). Wenn nicht
// gesetzt, verhält sich alles wie bisher (persönlicher GitHub-Account /
// persönlicher Vercel-Scope) — so bricht nichts, solange die Migration läuft.
const GITHUB_ORG    = process.env.GITHUB_ORG;
const VERCEL_TEAM_ID = process.env.VERCEL_TEAM_ID;
const PRAESENTATIONEN_KEY = 'praesentationen';

function withTeam(apiPath) {
  if (!VERCEL_TEAM_ID) return apiPath;
  const sep = apiPath.includes('?') ? '&' : '?';
  return `${apiPath}${sep}teamId=${VERCEL_TEAM_ID}`;
}

async function redisCmd(...args) {
  if (!REDIS_URL || !REDIS_TOKEN) return null;
  const res = await fetch(REDIS_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${REDIS_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  });
  const json = await res.json();
  return json.result;
}

// Beim erneuten Veröffentlichen derselben Firma (z.B. nach einer Korrektur)
// soll das bestehende Passwort weiterlaufen, statt bei jedem Deploy
// stillschweigend ein neues zu erzeugen und das vorher rausgegebene ungültig
// zu machen.
async function findExistingPassword(slug) {
  try {
    const raw = await redisCmd('GET', PRAESENTATIONEN_KEY);
    const list = raw ? JSON.parse(raw) : [];
    const existing = list.find(e => typeof e.id === 'string' && e.id.startsWith(slug + '-'));
    return existing ? existing.password : null;
  } catch (err) {
    console.warn('Konnte bestehendes Passwort nicht nachschlagen:', err.message);
    return null;
  }
}

async function logPresentation(entry) {
  try {
    const raw = await redisCmd('GET', PRAESENTATIONEN_KEY);
    const list = raw ? JSON.parse(raw) : [];
    // Erneutes Veröffentlichen derselben Firma ersetzt den bestehenden
    // Eintrag, statt einen zweiten (mit anderem Passwort) anzuhängen.
    const slugPrefix = entry.id.slice(0, entry.id.lastIndexOf('-') + 1);
    const filtered = list.filter(e => !(typeof e.id === 'string' && e.id.startsWith(slugPrefix)));
    filtered.unshift(entry);
    if (filtered.length > 100) filtered.splice(100);
    await redisCmd('SET', PRAESENTATIONEN_KEY, JSON.stringify(filtered));
  } catch (err) {
    console.warn('Konnte Präsentation nicht in Redis loggen:', err.message);
  }
}

async function gh(method, apiPath, body) {
  const res = await fetch('https://api.github.com' + apiPath, {
    method,
    headers: {
      Authorization: `token ${GITHUB_TOKEN}`,
      Accept: 'application/vnd.github.v3+json',
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* no body */ }
  return { status: res.status, data };
}

async function vc(method, apiPath, body) {
  const res = await fetch('https://api.vercel.com' + apiPath, {
    method,
    headers: {
      Authorization: `Bearer ${VERCEL_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* no body */ }
  return { status: res.status, data };
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Lädt eine Datei direkt bei Vercel hoch (Deployment-Files-API), ohne
// GitHub-Verknüpfung. Damit greift die Vercel-Hobby-Einschränkung "privates
// Repo + Organisation nicht unterstützt" gar nicht erst - die betrifft nur
// git-verknüpfte Projekte.
async function uploadVercelFile(buffer) {
  const sha = crypto.createHash('sha1').update(buffer).digest('hex');
  const res = await fetch('https://api.vercel.com/v2/files' + (VERCEL_TEAM_ID ? `?teamId=${VERCEL_TEAM_ID}` : ''), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${VERCEL_TOKEN}`,
      'Content-Type': 'application/octet-stream',
      'x-vercel-digest': sha,
    },
    body: buffer,
  });
  if (!res.ok) {
    let errData = null;
    try { errData = await res.json(); } catch { /* no body */ }
    throw new Error(`Vercel-Datei-Upload fehlgeschlagen (${sha}): ${res.status} ${JSON.stringify(errData)}`);
  }
  return { sha, size: buffer.length };
}

// Mirrors the Git Data API blob/tree/commit/ref-update sequence used by
// the working reference implementation in Sales_Neukunden_Demo/deploy.py.
async function pushFiles(owner, repo, files) {
  const ref = await gh('GET', `/repos/${owner}/${repo}/git/ref/heads/main`);
  if (!ref.data || !ref.data.object) throw new Error('Konnte main-Branch nicht lesen: ' + JSON.stringify(ref.data));
  const baseCommitSha = ref.data.object.sha;

  const baseCommit = await gh('GET', `/repos/${owner}/${repo}/git/commits/${baseCommitSha}`);
  if (!baseCommit.data || !baseCommit.data.tree) throw new Error('Konnte Basis-Commit nicht lesen: ' + JSON.stringify(baseCommit.data));
  const baseTreeSha = baseCommit.data.tree.sha;

  const treeEntries = [];
  for (const f of files) {
    const blob = await gh('POST', `/repos/${owner}/${repo}/git/blobs`, { content: f.contentB64, encoding: 'base64' });
    if (blob.status !== 200 && blob.status !== 201) {
      throw new Error(`Blob-Upload fehlgeschlagen (${f.repoPath}): ` + JSON.stringify(blob.data));
    }
    treeEntries.push({ path: f.repoPath, mode: '100644', type: 'blob', sha: blob.data.sha });
  }

  const tree = await gh('POST', `/repos/${owner}/${repo}/git/trees`, { base_tree: baseTreeSha, tree: treeEntries });
  if (!tree.data || !tree.data.sha) throw new Error('Tree konnte nicht erstellt werden: ' + JSON.stringify(tree.data));

  const commit = await gh('POST', `/repos/${owner}/${repo}/git/commits`, {
    message: 'Präsentation generiert',
    tree: tree.data.sha,
    parents: [baseCommitSha],
  });
  if (!commit.data || !commit.data.sha) throw new Error('Commit konnte nicht erstellt werden: ' + JSON.stringify(commit.data));

  const updateRef = await gh('PATCH', `/repos/${owner}/${repo}/git/refs/heads/main`, { sha: commit.data.sha });
  if (updateRef.status !== 200) throw new Error('Branch-Ref konnte nicht aktualisiert werden: ' + JSON.stringify(updateRef.data));

  return commit.data.sha;
}

async function deployPresentation(input) {
  const {
    templateId, companyName, contactPersonId, logoBase64, schulcardHtml,
  } = input;

  if (!GITHUB_TOKEN || !VERCEL_TOKEN) throw new Error('GITHUB_TOKEN/VERCEL_TOKEN sind nicht konfiguriert (.env prüfen).');

  const template = findTemplate(templateId);
  if (!template) throw new Error('Unbekannte Vorlage: ' + templateId);
  const person = findPerson(contactPersonId);
  if (!person) throw new Error('Unbekannter Ansprechpartner: ' + contactPersonId);
  if (!companyName) throw new Error('Firmenname fehlt.');
  if (!schulcardHtml) throw new Error('Schulcard fehlt – bitte zuerst Schritt 4 abschließen.');

  const slug = 'deinerstertag-' + slugify(companyName);
  const password = (await findExistingPassword(slug)) || generatePassword();

  // index.html mit relativen Dateinamen (nicht data:-URIs) — die referenzierten
  // Dateien werden unten mit hochgeladen. Passwort-Gate schützt die Live-Domain.
  const rendered = renderPresentation(input, { embed: false });
  await checkYoutubeVideos(rendered);
  const indexHtml = injectPasswordGate(rendered, password);

  const contactExt = (path.extname(person.photo) || '.jpg').replace(/^\./, '');
  const logoExt = extFromDataUrl(logoBase64, 'png');
  const logoB64 = (logoBase64 || '').split(',')[1] || '';

  const files = [];
  files.push({ repoPath: 'index.html', contentB64: Buffer.from(indexHtml, 'utf8').toString('base64') });
  files.push({ repoPath: 'schulcard.html', contentB64: Buffer.from(schulcardHtml, 'utf8').toString('base64') });

  const contactPhotoPath = path.join(__dirname, '..', person.photo);
  if (fs.existsSync(contactPhotoPath)) {
    files.push({ repoPath: 'contact-photo.' + contactExt, contentB64: fs.readFileSync(contactPhotoPath).toString('base64') });
  }
  if (logoB64) {
    files.push({ repoPath: 'customer-logo.' + logoExt, contentB64: logoB64 });
  }
  for (const assetName of template.staticAssets) {
    const assetPath = path.join(__dirname, '..', template.assetDir, assetName);
    if (fs.existsSync(assetPath)) {
      files.push({ repoPath: assetName, contentB64: fs.readFileSync(assetPath).toString('base64') });
    } else {
      console.warn('Statisches Asset fehlt, wird übersprungen:', assetPath);
    }
  }

  // 0. Owner ermitteln: neue Präsentationen landen in der Firmen-Org
  // (GITHUB_ORG), falls konfiguriert — sonst (Übergangszeit während der
  // Migration) weiterhin im persönlichen Account des Tokens.
  let owner;
  if (GITHUB_ORG) {
    owner = GITHUB_ORG;
  } else {
    const userRes = await gh('GET', '/user');
    owner = (userRes.data && userRes.data.login) || 'roberttgreve-web';
  }

  // 1. Repo erstellen (oder wiederverwenden, falls Name schon existiert)
  const createRepoPath = GITHUB_ORG ? `/orgs/${GITHUB_ORG}/repos` : '/user/repos';
  const createRepo = await gh('POST', createRepoPath, { name: slug, private: true, auto_init: true });
  if (createRepo.status !== 201 && createRepo.status !== 422) {
    throw new Error('GitHub-Repo konnte nicht erstellt werden: ' + JSON.stringify(createRepo.data));
  }
  // auto_init braucht einen Moment, bis der main-Branch existiert
  await sleep(2000);

  // 2. Dateien pushen (Git Data API: blobs -> tree -> commit -> ref) - dient
  // nur noch als Backup/Historie, nicht mehr als Quelle fürs Vercel-Deployment.
  await pushFiles(owner, slug, files);

  // 3+4. Dateien direkt bei Vercel hochladen und darüber deployen (KEINE
  // Git-Verknüpfung). Das Projekt wird dabei automatisch angelegt, falls es
  // noch nicht existiert - kein separater Erstellungs-Call nötig.
  const vercelFiles = [];
  for (const f of files) {
    const buffer = Buffer.from(f.contentB64, 'base64');
    const { sha, size } = await uploadVercelFile(buffer);
    vercelFiles.push({ file: f.repoPath, sha, size });
  }

  const deploy = await vc('POST', withTeam('/v13/deployments?forceNew=1'), {
    name: slug,
    files: vercelFiles,
    projectSettings: { framework: null, outputDirectory: '.' },
    target: 'production',
  });
  if (deploy.status !== 200 && deploy.status !== 201) {
    throw new Error('Deployment fehlgeschlagen: ' + JSON.stringify(deploy.data));
  }
  const projectId = deploy.data.projectId;

  // Vercel kürzt automatisch generierte .vercel.app-Domains bei langen Projektnamen
  // (~35-36 Zeichen) OHNE Fehlermeldung. Deshalb die tatsächlich zugewiesene Domain
  // abfragen statt sie selbst aus dem Slug zu konstruieren (sonst zeigt das Tool eine
  // URL an, die real gar nicht existiert -> 404).
  let liveUrl = `https://${slug}.vercel.app`;
  const domains = await vc('GET', withTeam(`/v9/projects/${projectId}/domains`));
  const realDomain = domains.data?.domains?.find(d => d.name.endsWith('.vercel.app'));
  if (realDomain) liveUrl = `https://${realDomain.name}`;

  await logPresentation({
    id: slug + '-' + Date.now(),
    companyName,
    url: liveUrl,
    password,
    contactPersonId,
    repo: `${owner}/${slug}`,
    projectId,
    createdAt: new Date().toISOString(),
  });

  return {
    url: liveUrl,
    deploymentUrl: deploy.data.url ? `https://${deploy.data.url}` : null,
    repo: `${owner}/${slug}`,
    projectId,
    password,
  };
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const result = await deployPresentation(req.body);
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
};

module.exports.config = { api: { bodyParser: { sizeLimit: '15mb' } }, maxDuration: 60 };
