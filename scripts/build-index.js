/**
 * build-index.js
 * Builds the chatbot knowledge base into a static module (lib/knowledge.js)
 * that is bundled into the edge function. No Redis/KV involved: the knowledge
 * base only changes when the repo changes, so it ships with the deploy and
 * can never expire, be evicted, or disappear with an inactive database.
 *
 * - Re-embeds only when entity text changes (content hash check).
 * - If embedding fails (no key, API down), keeps the existing committed
 *   lib/knowledge.js so the deploy still succeeds.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { createHash } from 'crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const OUT_DIR = join(ROOT, 'lib');
const OUT_FILE = join(OUT_DIR, 'knowledge.js');

// Must match EMBEDDING_MODEL / EMBEDDING_DIM in api/chat.js
const EMBEDDING_MODEL = 'gemini-embedding-001';
const EMBEDDING_DIM = 768;

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

function readJSON(relativePath) {
  return JSON.parse(readFileSync(join(ROOT, relativePath), 'utf-8'));
}

function loadEntities() {
  const entities = [];
  entities.push({ ...readJSON('data/entities/person.json'), _type: 'person' });
  for (const e of readJSON('data/entities/experiences.json')) entities.push({ ...e, _type: 'experience' });
  for (const p of readJSON('data/entities/projects.json')) entities.push({ ...p, _type: 'project' });
  for (const ed of readJSON('data/entities/education.json')) entities.push({ ...ed, _type: 'education' });
  for (const l of readJSON('data/entities/leadership.json')) entities.push({ ...l, _type: 'leadership' });
  entities.push({ ...readJSON('data/entities/skills.json'), _type: 'skills' });
  if (existsSync(join(ROOT, 'data/entities/repos.json'))) {
    for (const r of readJSON('data/entities/repos.json')) entities.push({ ...r, _type: 'repo' });
  }
  entities.push(...loadMemoryContext());
  return entities;
}

/**
 * memory_context.md holds the deep story behind each role and project.
 * Split it into one retrievable chunk per section so the chatbot can pull
 * exactly the part a question is about. (The file itself is never served.)
 */
function loadMemoryContext() {
  const path = join(ROOT, 'memory_context.md');
  if (!existsSync(path)) return [];
  const chunks = [];
  let heading = null;
  let body = [];
  const flush = () => {
    const text = body.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^-{3,}$/gm, '').trim();
    if (heading && text) {
      const label = heading.replace(/^#+\s*/, '').replace(/\s+[—–]\s+/g, ': ');
      const id = 'doc:' + label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
      chunks.push({ id, type: 'doc', label, properties: { text }, _type: 'doc' });
    }
  };
  for (const line of readFileSync(path, 'utf-8').split('\n')) {
    if (/^#{2,3} /.test(line)) {
      flush();
      heading = line;
      body = [];
    } else if (heading) {
      body.push(line);
    }
  }
  flush();
  return chunks;
}

function entityToText(entity) {
  const props = entity.properties || {};
  switch (entity._type) {
    case 'person':
      return `${props.name || entity.label}. ${props.headline || ''}. ${props.summary || ''}`.trim();
    case 'experience':
      return `Work experience: ${props.position || entity.label} at ${props.company || ''} (${props.duration || ''}). ${(props.highlights || []).join('. ')}`.trim();
    case 'project': {
      const tech = (props.tech || props.technologies || []).join(', ');
      return `Project: ${entity.label}. ${props.description || ''}. Technologies: ${tech}. Achievement: ${props.achievement || ''}`.trim();
    }
    case 'education':
      return `${props.institution || entity.label}. ${props.degree || ''}${props.activities ? `. ${props.activities}` : ''}`.trim();
    case 'skills':
      return `Technical skills: AI/ML: ${(props.ai_ml || []).join(', ')}. Data & Cloud: ${(props.data_cloud || []).join(', ')}. Programming: ${(props.programming || []).join(', ')}. Infrastructure: ${(props.infrastructure || []).join(', ')}`.trim();
    case 'leadership':
      return `${props.position || entity.label} at ${props.organization || ''} (${props.duration || ''})${props.achievement ? `. ${props.achievement}` : ''}`.trim();
    case 'doc':
      return `${entity.label}. ${props.text}`;
    case 'repo':
      return `GitHub repository: ${entity.label}. ${props.description || ''}. Language: ${props.language || ''}. Topics: ${(props.topics || []).join(', ')}. ${(props.readme_excerpt || '').slice(0, 500)}`.trim();
    default:
      return entity.label || entity.id || '';
  }
}

async function batchEmbed(texts) {
  const out = [];
  for (let i = 0; i < texts.length; i += 100) {
    const requests = texts.slice(i, i + 100).map((text) => ({
      model: `models/${EMBEDDING_MODEL}`,
      content: { parts: [{ text }] },
      outputDimensionality: EMBEDDING_DIM,
    }));
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${EMBEDDING_MODEL}:batchEmbedContents?key=${GEMINI_API_KEY}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requests }) }
    );
    if (!res.ok) throw new Error(`Gemini embedding API error (${res.status}): ${await res.text()}`);
    const data = await res.json();
    // Round to keep the bundle small; cosine similarity is unaffected in practice
    out.push(...data.embeddings.map((e) => e.values.map((v) => Math.round(v * 1e5) / 1e5)));
  }
  return out;
}

function readExistingHash() {
  if (!existsSync(OUT_FILE)) return null;
  const m = readFileSync(OUT_FILE, 'utf-8').match(/^\/\/ hash: (\w+)/m);
  return m ? m[1] : null;
}

async function main() {
  console.log('=== Build Index: Starting ===');

  const entities = loadEntities();
  const edges = readJSON('data/edges.json');
  const intents = readJSON('data/intents.json');
  const texts = entities.map(entityToText);
  console.log(`Loaded ${entities.length} entities, ${edges.length} edges, ${Object.keys(intents).length} intents`);

  const hash = createHash('sha256')
    .update(JSON.stringify({ EMBEDDING_MODEL, EMBEDDING_DIM, entities, edges, intents, texts }))
    .digest('hex')
    .slice(0, 16);

  if (readExistingHash() === hash) {
    console.log('Knowledge base unchanged; keeping lib/knowledge.js');
    return;
  }

  if (!GEMINI_API_KEY) {
    console.warn('WARNING: GEMINI_API_KEY not set; keeping existing lib/knowledge.js (may be stale)');
    return;
  }

  let embeddings;
  try {
    embeddings = await batchEmbed(texts);
  } catch (err) {
    console.warn(`WARNING: embedding failed, keeping existing lib/knowledge.js: ${err.message}`);
    return;
  }

  const byId = {};
  const embeddingIndex = [];
  entities.forEach((entity, i) => {
    const { _type, ...data } = entity;
    byId[entity.id] = data;
    embeddingIndex.push([entity.id, embeddings[i]]);
  });

  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(
    OUT_FILE,
    `// hash: ${hash}\n// GENERATED by scripts/build-index.js. Do not edit; edit data/ and run \`npm run build\`.\n` +
      `export default ${JSON.stringify({ embeddingDim: EMBEDDING_DIM, entities: byId, embeddingIndex, edges, intents })};\n`
  );
  console.log(`Wrote lib/knowledge.js (${entities.length} entities, dim=${EMBEDDING_DIM})`);
}

main().catch((err) => {
  // Never fail the deploy over the index; the committed file is the fallback
  console.error('Build index error (continuing with existing lib/knowledge.js):', err);
});
