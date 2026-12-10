// Ponte HTTP (MCP) para o godot-mcp, que só fala stdio. Sem dependências extras.
import http from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const SECRET = process.env.MCP_SECRET || '';
if (!/^[A-Za-z0-9_-]{24,}$/.test(SECRET)) {
  console.error('Defina MCP_SECRET com 24 ou mais letras e números.');
  process.exit(1);
}
const ROOT = process.env.PROJECTS_DIR || '/projects';
const BASE = process.env.RENDER_EXTERNAL_URL || '';
await fs.mkdir(ROOT, { recursive: true });

// Processo do godot-mcp (não recebe o segredo)
const env = { ...process.env };
delete env.MCP_SECRET;
const child = spawn('node', [process.env.MCP_CHILD || 'build/index.js'], { env, stdio: ['pipe', 'pipe', 'inherit'] });
child.on('exit', () => process.exit(1));
const pending = new Map();
let nextId = 1;
createInterface({ input: child.stdout }).on('line', (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  pending.get(m.id)?.(m);
});
const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
function ask(method, params) {
  const id = nextId++;
  return new Promise((resolve) => {
    const t = setTimeout(() => done({ error: { code: -32000, message: 'Tempo esgotado' } }), 120000);
    function done(m) { clearTimeout(t); pending.delete(id); resolve(m); }
    pending.set(id, done);
    send({ jsonrpc: '2.0', id, method, params });
  });
}
const init = await ask('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'bridge', version: '1' } });
if (!init.result) { console.error('godot-mcp não iniciou', init.error); process.exit(1); }
send({ jsonrpc: '2.0', method: 'notifications/initialized' });

// Ferramentas extras: arquivos e download
function safe(project, file = '') {
  if (!/^[A-Za-z0-9_-]+$/.test(project || '')) throw new Error('Nome de projeto inválido (use letras, números, _ ou -)');
  const base = path.join(ROOT, project);
  const full = path.resolve(base, file);
  if (full !== base && !full.startsWith(base + path.sep)) throw new Error('Caminho fora do projeto');
  return full;
}
const str = { type: 'string' };
const tool = (name, description, keys) => ({ name, description, inputSchema: { type: 'object', properties: Object.fromEntries(keys.map((k) => [k, str])), required: keys } });
const extra = [
  tool('write_file', `Cria ou substitui um arquivo de texto (script, cena, project.godot). Os projetos ficam em ${ROOT}/<project>; use esse caminho como projectPath nas outras ferramentas.`, ['project', 'path', 'content']),
  tool('read_file', 'Lê um arquivo de texto do projeto.', ['project', 'path']),
  tool('list_files', 'Lista os arquivos do projeto.', ['project']),
  tool('download_link', 'Gera o link para baixar o projeto em .zip. Entregue ao usuário. O servidor pode apagar os arquivos ao reiniciar.', ['project']),
];
async function runExtra(name, a) {
  if (name === 'write_file') {
    const f = safe(a.project, a.path);
    await fs.mkdir(path.dirname(f), { recursive: true });
    await fs.writeFile(f, a.content);
    return `Salvo: ${f}`;
  }
  if (name === 'read_file') return fs.readFile(safe(a.project, a.path), 'utf8');
  if (name === 'list_files') return (await fs.readdir(safe(a.project), { recursive: true })).join('\n');
  await fs.access(safe(a.project));
  return `${BASE}/${SECRET}/download/${a.project}.zip`;
}

async function handle(m) {
  const reply = (r) => ({ jsonrpc: '2.0', id: m.id, ...r });
  if (m.method === 'initialize') return reply({ result: init.result });
  if (m.method === 'ping') return reply({ result: {} });
  if (m.method === 'tools/list') {
    const r = await ask(m.method, m.params);
    if (!r.result) return reply({ error: r.error });
    // O editor gráfico não existe no servidor
    return reply({ result: { tools: [...r.result.tools.filter((t) => t.name !== 'launch_editor'), ...extra] } });
  }
  if (m.method === 'tools/call' && extra.some((t) => t.name === m.params?.name)) {
    try {
      const text = await runExtra(m.params.name, m.params.arguments || {});
      return reply({ result: { content: [{ type: 'text', text }] } });
    } catch (e) {
      return reply({ result: { content: [{ type: 'text', text: e.message }], isError: true } });
    }
  }
  const r = await ask(m.method, m.params);
  return reply(r.error ? { error: r.error } : { result: r.result });
}

const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

http.createServer(async (req, res) => {
  const end = (code, body, type = 'text/plain') => { res.writeHead(code, { 'Content-Type': type }); res.end(body); };
  try {
    const [, key = '', route = '', file = ''] = new URL(req.url, 'http://x').pathname.split('/');
    if (!key) return end(200, 'ok');
    if (!same(Buffer.from(key).toString('latin1'), SECRET)) return end(404, 'nao encontrado');

    if (req.method === 'GET' && route === 'download' && file.endsWith('.zip')) {
      const dir = safe(file.slice(0, -4));
      await fs.access(dir);
      return execFile('zip', ['-qry', '-', '.', '-x', '.godot/*'], { cwd: dir, encoding: 'buffer', maxBuffer: 50e6 },
        (err, out) => (err ? end(500, 'erro ao compactar') : end(200, out, 'application/zip')));
    }
    if (route !== 'mcp') return end(404, 'nao encontrado');
    if (req.method !== 'POST') return end(405, 'use POST');

    const chunks = [];
    let size = 0;
    for await (const c of req) {
      if ((size += c.length) > 5e6) return end(413, 'grande demais');
      chunks.push(c);
    }
    const m = JSON.parse(Buffer.concat(chunks).toString());
    if (m.id === undefined) return end(202, '');
    end(200, JSON.stringify(await handle(m)), 'application/json');
  } catch (e) {
    console.error(e);
    if (!res.headersSent) end(400, 'erro');
  }
}).listen(process.env.PORT || 10000, '0.0.0.0', () => console.log('Conector no ar'));
