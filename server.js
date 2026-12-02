// Agente Oncoway — Servidor unificado
// -------------------------------------------------------------------
// Este único servidor cuida de:
// 1) Login dos alunos por e-mail, com "primeiro acesso" (o aluno cria a própria senha)
// 2) O app web dos alunos (pasta /public)
// 3) A área da mentora (/admin) — gerenciar acervo e convites de alunos
// 4) O bot de WhatsApp (/webhook)
//
// Veja o README.md para o passo a passo de configuração e deploy.

const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
let Pool;
try { Pool = require('pg').Pool; } catch (e) { Pool = null; }
require('dotenv').config();

const app = express();
app.set('trust proxy', 1); // atrás do proxy do Render: req.ip passa a ser o IP real do visitante
app.use(express.json({ limit: '25mb' }));

const PORT = process.env.PORT || 3000;
const VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN;
const WHATSAPP_TOKEN = process.env.WHATSAPP_ACCESS_TOKEN;
const PHONE_NUMBER_ID = process.env.WHATSAPP_PHONE_NUMBER_ID;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const ADMIN_USER = process.env.ADMIN_USER || 'mentora';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const DATABASE_URL = process.env.DATABASE_URL;

const DOCS_PATH = path.join(__dirname, 'docs.json');
const STUDENTS_PATH = path.join(__dirname, 'students.json');

// ---------- Camada de dados ----------
// Se DATABASE_URL estiver configurada (ex: Supabase/Postgres), os dados ficam guardados
// lá — sobrevivem a reinícios e redeploys do servidor. Se não estiver configurada, o
// sistema continua funcionando com os arquivos locais (docs.json / students.json), do
// jeito que já funcionava antes — mas com o risco já conhecido de perda em planos gratuitos
// sem disco persistente.
const useDb = Boolean(DATABASE_URL && Pool);
let pool = null;
if (useDb) {
  pool = new Pool({
    connectionString: DATABASE_URL,
    ssl: DATABASE_URL.includes('localhost') ? false : { rejectUnauthorized: false }
  });
} else {
  console.warn('DATABASE_URL não configurada (ou pacote "pg" ausente) — usando arquivos locais. Configure DATABASE_URL para não correr risco de perder dados em reinícios do servidor.');
}

async function initDb() {
  if (!useDb) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS docs (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT now()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS students (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_set BOOLEAN DEFAULT FALSE,
      salt TEXT,
      hash TEXT,
      created_at TIMESTAMPTZ DEFAULT now()
    );
  `);
  // Telefone de WhatsApp (opcional) — usado para restringir o bot só a alunos matriculados.
  // ALTER com IF NOT EXISTS garante que funciona tanto em bancos novos quanto já existentes.
  await pool.query(`ALTER TABLE students ADD COLUMN IF NOT EXISTS phone TEXT;`);
  // Rastreamento de acesso (aditivo — não afeta login/senha existentes de ninguém).
  await pool.query(`ALTER TABLE students ADD COLUMN IF NOT EXISTS last_login TIMESTAMPTZ;`);
  await pool.query(`ALTER TABLE students ADD COLUMN IF NOT EXISTS login_count INT DEFAULT 0;`);
  // Conversas salvas dos alunos (para reabrir depois, como no histórico do Claude).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      student_id TEXT REFERENCES students(id) ON DELETE CASCADE,
      title TEXT,
      created_at TIMESTAMPTZ DEFAULT now(),
      updated_at TIMESTAMPTZ DEFAULT now()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT now()
    );
  `);
  // Para o painel de atividade: de onde veio a resposta (acervo/geral) e quais materiais
  // foram usados — permite montar o ranking de "assuntos mais procurados".
  await pool.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS tier TEXT;`);
  await pool.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS source_doc_ids JSONB;`);
  // Por que a resposta da IA terminou: 'end_turn' (completa), 'max_tokens' (bateu no teto,
  // mesmo depois das continuações) ou 'erro_parcial'. Sem esta coluna não há como medir
  // quantas respostas ainda saem cortadas — e o aluno era avisado de nada.
  await pool.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS stop_reason TEXT;`);
  // Triagem Oncoway: ficha catalográfica estruturada por artigo (tipo de neoplasia, tópicos,
  // palavras-chave, resumo) — gerada uma vez por artigo, usada para melhorar a busca.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS doc_metadata (
      doc_id TEXT PRIMARY KEY REFERENCES docs(id) ON DELETE CASCADE,
      tipo_neoplasia JSONB,
      topicos JSONB,
      palavras_chave JSONB,
      resumo TEXT,
      tipo_documento TEXT,
      catalogued_at TIMESTAMPTZ DEFAULT now()
    );
  `);
  // ---- Busca semântica (pgvector) ----
  // A busca por palavra exigia que a aluna escrevesse o termo que está no artigo: "cachorro"
  // não achava "dogs", "tratar" não achava "treatment". Os trechos agora são guardados como
  // vetores (embeddings) e a busca passa a ser por SENTIDO. O acervo é fatiado uma única vez,
  // na indexação — não a cada pergunta.
  try { await pool.query('CREATE EXTENSION IF NOT EXISTS vector;'); }
  catch (e) { /* sem permissão aqui: a extensão pode já estar ligada pelo painel do Supabase */ }
  try {
    const tipo = await pool.query("SELECT 1 FROM pg_type WHERE typname = 'vector' LIMIT 1");
    pgvectorReady = tipo.rowCount > 0;
  } catch (e) { pgvectorReady = false; }
  if (pgvectorReady) {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS doc_chunks (
        id TEXT PRIMARY KEY,
        doc_id TEXT REFERENCES docs(id) ON DELETE CASCADE,
        ord INT,
        text TEXT NOT NULL,
        embedding vector(${EMBEDDING_DIM}),
        modelo TEXT,
        created_at TIMESTAMPTZ DEFAULT now()
      );
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS doc_chunks_doc ON doc_chunks (doc_id);`);
    try {
      await pool.query(`CREATE INDEX IF NOT EXISTS doc_chunks_hnsw ON doc_chunks USING hnsw (embedding vector_cosine_ops);`);
    } catch (e) { console.warn('Busca semântica: índice HNSW não criado (' + e.message + ') — a busca funciona, só mais lenta.'); }
    console.log('Busca semântica: ativa (pgvector, ' + EMBEDDING_DIM + ' dimensões, modelo ' + EMBEDDING_MODEL + ').');
  } else {
    console.warn('Busca semântica: INATIVA — extensão pgvector ausente. Ative "vector" no Supabase (Database > Extensions) e reinicie.');
  }
  // Colunas de ficha que o código JÁ lia mas que nunca foram criadas: sem elas o filtro de
  // espécie nunca filtrava, e uma dose felina podia ser respondida com protocolo canino.
  await pool.query(`ALTER TABLE doc_metadata ADD COLUMN IF NOT EXISTS especie TEXT;`);
  await pool.query(`ALTER TABLE doc_metadata ADD COLUMN IF NOT EXISTS local_anatomico TEXT;`);
  await pool.query(`ALTER TABLE doc_metadata ADD COLUMN IF NOT EXISTS referencia_completa TEXT;`);
  await pool.query(`ALTER TABLE doc_metadata ADD COLUMN IF NOT EXISTS autores TEXT;`);
  await pool.query(`ALTER TABLE doc_metadata ADD COLUMN IF NOT EXISTS ano TEXT;`);
  await pool.query(`ALTER TABLE doc_metadata ADD COLUMN IF NOT EXISTS revista TEXT;`);
  await pool.query(`ALTER TABLE doc_metadata ADD COLUMN IF NOT EXISTS doi TEXT;`);
  // Marca que o material foi dispensado da indexação (é só bibliografia, ou não tem texto
  // clínico). Sem esta marca o documento voltaria para a fila em toda rodada e TRAVARIA a
  // indexação do acervo inteiro: a fila é "documento sem trecho", e ele nunca terá trecho.
  await pool.query(`ALTER TABLE doc_metadata ADD COLUMN IF NOT EXISTS sem_indexacao_motivo TEXT;`);
  // Falha de CATALOGAÇÃO é um problema diferente de "não indexar": fica em campo próprio para
  // não contaminar os contadores de indexação (um material pode catalogar e ainda assim não
  // gerar trecho, e vice-versa).
  await pool.query(`ALTER TABLE doc_metadata ADD COLUMN IF NOT EXISTS catalog_erro TEXT;`);

  // Triagem Oncoway: doses/protocolos extraídos dos artigos, isolados numa tabela própria
  // para a mentora revisar (e para permitir, no futuro, detectar divergências entre fontes).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS doc_doses (
      id TEXT PRIMARY KEY,
      doc_id TEXT REFERENCES docs(id) ON DELETE CASCADE,
      fonte_nome TEXT,
      medicamento TEXT,
      dose TEXT,
      indicacao TEXT,
      especie TEXT,
      created_at TIMESTAMPTZ DEFAULT now()
    );
  `);
  // Configurações do app (identidade da mentora, modo de busca na internet) — editáveis pelo /admin.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TIMESTAMPTZ DEFAULT now()
    );
  `);
  // Planos e cotas. Alunos já existentes ficam no plano Mentoria (DEFAULT), então nada muda para eles.
  await pool.query(`ALTER TABLE students ADD COLUMN IF NOT EXISTS plan TEXT DEFAULT 'mentoria';`);
  await pool.query(`ALTER TABLE students ADD COLUMN IF NOT EXISTS free_exams_used INT DEFAULT 0;`);
  // Cadastro aberto: contas criadas pelo próprio usuário precisam confirmar o e-mail. Contas antigas ficam confirmadas.
  await pool.query(`ALTER TABLE students ADD COLUMN IF NOT EXISTS email_verified BOOLEAN DEFAULT TRUE;`);
  await pool.query(`ALTER TABLE students ADD COLUMN IF NOT EXISTS source TEXT DEFAULT 'convite';`);
  await pool.query(`ALTER TABLE students ADD COLUMN IF NOT EXISTS terms_accepted_at TIMESTAMPTZ;`);
  await access.init(); // CRMV / atestado de matrícula
  await billing.init(); // Asaas: colunas de cobrança + tabela billing_events
  await pool.query(`
    CREATE TABLE IF NOT EXISTS auth_tokens (
      token_hash TEXT PRIMARY KEY,
      student_id TEXT REFERENCES students(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      used_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT now()
    );
  `);
  // Registro de uso (cotas + custo real estimado de cada resposta).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS usage_events (
      id BIGSERIAL PRIMARY KEY,
      student_id TEXT REFERENCES students(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      channel TEXT,
      tier TEXT,
      input_tokens INT DEFAULT 0,
      output_tokens INT DEFAULT 0,
      searches INT DEFAULT 0,
      cost_usd NUMERIC(12,6) DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT now()
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS usage_events_student_time ON usage_events (student_id, created_at);`);
  // Aparência: imagens (logo, foto da mentora, banners) e banners editáveis pelo /admin.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_assets (
      key TEXT PRIMARY KEY,
      mime TEXT NOT NULL,
      data TEXT NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT now()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_banners (
      id TEXT PRIMARY KEY,
      title TEXT,
      body TEXT,
      link_url TEXT,
      link_label TEXT,
      active BOOLEAN DEFAULT TRUE,
      position INT DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT now()
    );
  `);
  // Semeia o acervo de exemplo na primeira vez, se a tabela estiver vazia e existir um docs.json local.
  const { rows } = await pool.query('SELECT COUNT(*)::int AS count FROM docs');
  if (rows[0].count === 0 && fs.existsSync(DOCS_PATH)) {
    const seed = JSON.parse(fs.readFileSync(DOCS_PATH, 'utf8'));
    for (const d of seed) {
      await pool.query('INSERT INTO docs (id, name, text) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING', [d.id, d.name, d.text]);
    }
    console.log(`Banco de dados: acervo semeado com ${seed.length} materiais de exemplo.`);
  }
}

// ---- Acervo (docs) ----
// Cache em memória: evita buscar o texto completo de TODOS os artigos no banco a cada
// pergunta de aluno (isso estava consumindo o egress do Supabase rapidamente). O cache só
// é renovado quando um material é adicionado/removido, ou a cada 10 minutos por segurança.
// ---------- Busca semântica: configuração ----------
// O provedor de embeddings é separado do provedor que escreve a resposta. A Anthropic não
// tem modelo de embeddings; a geração continua nela. Trocar de provedor aqui não muda o
// código da busca — só estas variáveis de ambiente.
const EMBEDDING_PROVIDER = (process.env.EMBEDDING_PROVIDER || 'openai').toLowerCase();
const EMBEDDING_MODEL = process.env.EMBEDDING_MODEL
  || (EMBEDDING_PROVIDER === 'voyage' ? 'voyage-4' : 'text-embedding-3-small');
const EMBEDDING_DIM = parseInt(process.env.EMBEDDING_DIM || (EMBEDDING_PROVIDER === 'voyage' ? '1024' : '1536'), 10);
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';
const VOYAGE_API_KEY = process.env.VOYAGE_API_KEY || '';
const EMBED_BATCH = 64;

// null = ainda não conferido; true/false = extensão pgvector presente ou não.
let pgvectorReady = null;

function embeddingConfigured() {
  return EMBEDDING_PROVIDER === 'voyage' ? Boolean(VOYAGE_API_KEY) : Boolean(OPENAI_API_KEY);
}

// Gera os vetores de uma lista de textos. Devolve na MESMA ordem da entrada.
// Repete com espera crescente quando o provedor limita a taxa (429) — o tier sem cartão do
// Voyage permite só 3 requisições por minuto e falharia na primeira tentativa.
async function embedTexts(textos, tipo = 'document') {
  if (!textos.length || !embeddingConfigured()) return [];
  const saida = [];
  for (let i = 0; i < textos.length; i += EMBED_BATCH) {
    const lote = textos.slice(i, i + EMBED_BATCH).map(t => String(t || '').slice(0, 8000));
    let tentativa = 0;
    for (;;) {
      try {
        let resp, dados;
        if (EMBEDDING_PROVIDER === 'voyage') {
          resp = await fetch(process.env.VOYAGE_API_URL || 'https://api.voyageai.com/v1/embeddings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + VOYAGE_API_KEY },
            body: JSON.stringify({ input: lote, model: EMBEDDING_MODEL, input_type: tipo === 'query' ? 'query' : 'document' })
          });
        } else {
          resp = await fetch(process.env.OPENAI_API_URL || 'https://api.openai.com/v1/embeddings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + OPENAI_API_KEY },
            body: JSON.stringify({ model: EMBEDDING_MODEL, input: lote, dimensions: EMBEDDING_DIM })
          });
        }
        dados = await resp.json();
        if (!resp.ok) throw new Error((dados && dados.error && dados.error.message) || ('HTTP ' + resp.status));
        const vetores = (dados.data || []).slice().sort((a, b) => a.index - b.index).map(x => x.embedding);
        if (vetores.length !== lote.length) throw new Error('o provedor devolveu ' + vetores.length + ' vetores para ' + lote.length + ' trechos');
        saida.push(...vetores);
        break;
      } catch (e) {
        tentativa++;
        if (tentativa >= 4) throw e;
        console.warn('Embeddings: tentativa ' + tentativa + ' falhou (' + e.message + '), aguardando.');
        await new Promise(r => setTimeout(r, 1500 * tentativa));
      }
    }
  }
  return saida;
}

// Indexa UM material: fatia o texto e grava os vetores. Devolve quantos trechos gravou.
// ---------- Limpeza da bibliografia antes de indexar ----------
// Um artigo tem duas partes de peso muito diferente: o corpo (conduta, dose, prognóstico) e a
// bibliografia (autor, revista, ano). A bibliografia cita o assunto do artigo em cada linha,
// então ela CASA com qualquer pergunta sobre o tema — e, por não ter conteúdo clínico, vira
// ruído que ocupa as primeiras posições. Medido num artigo real: 45 de 54 trechos eram
// referências. Aqui ela é retirada do que vai para o índice.
// O texto original NÃO é alterado: a catalogação continua lendo o artigo inteiro justamente
// para extrair autores, ano, revista e DOI — que é de onde a citação deve sair.
const CABECALHO_REFS = /^[ \t]*(refer[eê]ncias( bibliogr[aá]ficas)?|bibliografia|literatura citada|references|bibliography|works cited|leitura recomendada)[ \t]*[:.]?[ \t]*$/im;

// Uma linha é "referência" quando parece citação: autor + (ano + revista, ou DOI, ou numeração).
// Conservador de propósito: na dúvida, MANTÉM — perder conteúdo clínico é pior que manter ruído.
function linhaPareceReferencia(linha) {
  const t = linha.trim();
  if (t.length < 25) return false;
  const temAno = /\b(19|20)\d{2}\b/.test(t);
  const temDoi = /\bdoi\b|\b10\.\d{4,9}\//i.test(t);
  const temRevista = /\b(J\s?Vet|Vet\s?Comp|Vet\s?Clin|J\s?Am\s?Vet|J\s?Small|Res\s?Vet|Am\s?J\s?Vet|Pesq|Arq\s?Bras|Ci[eê]ncia\s?Rural|Front\s?Vet|BMC|PLoS|Sci\s?Rep)\b/i.test(t);
  const numerada = /^\s*(\[?\d{1,3}[\].)]|\d{1,3}\s*[-–])\s/.test(t);
  const temPagina = /\b\d{1,4}\s*[:(]\s*\d|\b\d+\s*[-–]\s*\d+\s*[.;]?\s*$/i.test(t);
  const autorInicial = /^\s*(\[?\d{1,3}[\].)]\s*)?[A-ZÀ-Ü][A-Za-zÀ-ü'\-]+(\s+[A-ZÀ-Ü][A-Za-zÀ-ü'\-]+)?(,|\s)(\s*[A-Z]{1,3}\b|[A-Z]\.)/.test(t);
  // DOI sozinho NÃO faz de uma linha uma referência: artigo real traz "https://doi.org/10..."
  // no cabeçalho e no corpo. A citação se reconhece pelo CONJUNTO: numeração/sobrenome + ano +
  // revista ou página. Era por isso que o melhor trecho do acervo estava sendo descartado.
  const doiNumerado = /^\s*\[?\d{1,3}[\].)]/.test(t) && temDoi;
  if (doiNumerado) return true;
  if (numerada && (temAno || temRevista)) return true;
  if (autorInicial && temAno && (temRevista || temPagina)) return true;
  if (temRevista && temAno && temPagina) return true;
  return false;
}

// Conta SINAIS de citação num trecho inteiro. Uma lista de referências numa única linha corrida
// ("...Vet Rec 2017;180:303. 14. Greenlee PG, ... Cancer 1990;66:480-90. 15. Marconato L...")
// não parece uma citação quando olhada linha a linha — mas tem muitos sinais por trecho.
// Vocabulario clinico em PT e EN. Decide se o trecho tem conduta, desfecho ou exame --
// a unica evidencia de que ele serve para responder uma pergunta clinica. O acervo e
// majoritariamente artigo em ingles: com a lista so em portugues, prosa clinica real tirava
// nota ZERO e era descartada. Medido em 13 artigos: 49% dos trechos de corpo reprovados
// eram exatamente isso.
const RE_TERMO_CLINICO = /\b(remiss\w*|sobrevida|progn\w*|dose|doses|dosing|dosage|mg\s*\/?\s*kg|estadiamento|estadiar|subest\w*|tratamento|tratad\w*|protocolo|quimioterapia|cirurgia|recidiva|recaída|resposta|responderam|toler\w*|efeito\w*|toxic\w*|exame|diagn\w*|paciente|patients?|c[ãa]o|c[ãa]es|dogs?|gato|gatos|cats?|canine|feline|treatment|treatments|treated|treating|therapy|therapies|chemotherapy|chemotherapeutic|protocol|protocols|regimen|regimens|response|responded|responders|remission|remissions|relapse|relapsed|refractory|rescue|survival|prognosis|prognostic|diagnosis|diagnosed|staging|staged|toxicity|toxicoses|adverse|efficacy|outcome|outcomes|median|induction|maintenance|consolidation|neoplasia|tumou?r|lymphoma|carcinoma|sarcoma|mastocytoma|clinical|cycle|cycles|week|weeks|study|studies|group|groups)\b/i;
const RE_REVISTA = /\b(J\s?Vet\s?(Intern|Emerg)?\s?Med|Vet\s?Comp\s?Oncol|Vet\s?Clin\s?North\s?Am|J\s?Am\s?Vet\s?Med\s?Assoc|J\s?Small\s?Anim\s?Pract|Vet\s?Rec|Vet\s?Pathol|Cancer\s?Res|J\s?Vet\s?Diagn\s?Invest|Front\s?Vet\s?Sci|BMC\s?Vet\s?Res|PLoS\s?One|Sci\s?Rep|Pesq\s?Vet\s?Bras|Arq\s?Bras\s?Med\s?Vet|Ci[eê]ncia\s?Rural|Acta\s?Sci\s?Vet|Res\s?Vet\s?Sci)\b/gi;
function sinaisDeCitacao(texto) {
  const t = String(texto || '');
  return {
    revistas: (t.match(RE_REVISTA) || []).length,
    // "12):1179-1187." / "2001;42:377-384." — volume:páginas típico de citação
    volumes: (t.match(/\b\d{1,4}\s*[:(]\s*\d{1,4}\s*[-–]\s*\d{1,4}/g) || []).length,
    numeradas: (t.match(/(?:^|\s)(?:\[?\d{1,3}[\].)]|\d{1,3}\.)\s+[A-ZÀ-Ü][a-zà-ü]{2,}/g) || []).length,
    doispontos: (t.match(/\bdoi\s*:\s*10\.|\b10\.\d{4,9}\//gi) || []).length,
    // Faixa numerica no FIM do segmento e nunca seguida de unidade: "8-12 months", "12-35%"
    // e "101-2127 days" sao faixas de texto clinico, nao intervalo de paginas. Antes eles
    // contavam como pagina de artigo e ajudavam a reprovar o melhor material do acervo.
    paginas: (t.match(/\b\d{1,4}\s*[-–]\s*\d{1,4}\s*(?:\(|$|[.;]\s|\n)/gm) || []).length
  };
}

// O trecho é essencialmente bibliografia quando acumula sinais de citação e tem pouca prosa.
// Conservador: só descarta com evidência forte, porque perder conteúdo clínico é pior.
// Sinal de citação por mil caracteres. É a régua que não depende do tamanho do texto nem de
// reconhecer linha a linha — mede o mesmo em um parágrafo e em uma página.
function densidadeCitacao(texto) {
  const t = String(texto || '');
  if (!t.length) return 0;
  const s = sinaisDeCitacao(t);
  const pontos = s.revistas * 3 + s.volumes * 2 + s.numeradas + s.doispontos * 2 + s.paginas;
  return pontos * 1000 / t.length;
}

function trechoEBibliografia(texto) {
  const t = String(texto || '');
  if (t.trim().length < 80) return false;
  const s = sinaisDeCitacao(t);
  // DENSIDADE, nao contagem absoluta: um trecho de 1.200 caracteres acumula sinais so por ser
  // longo, e a contagem crua reprovava prosa clinica comprida. A bibliografia tem densidade
  // alta; o corpo, baixa.
  // Corpo de artigo real mede no máximo 0,9; bibliografia tem mediana 10,6. O limiar 6 fica no
  // meio do vazio entre os dois — e, por ser densidade, vale igual para trecho curto e longo.
  const densidade = densidadeCitacao(t);
  // Prosa clinica: frase longa, com termo clinico e sem cara de citacao, nos dois idiomas.
  const frases = t.split(/(?<=[.!?])\s+/).filter(f => f.trim().length > 40);
  const prosaClinica = frases.filter(f => {
    const semCitacao = !/doi|10\.\d{4,9}\//i.test(f) && sinaisDeCitacao(f).revistas === 0;
    return semCitacao && RE_TERMO_CLINICO.test(f);
  }).length;
  if (prosaClinica >= 2) return false;          // tem prosa clinica: nao e so bibliografia
  // Calibrado com parágrafos rotulados por XML (corpo x ref-list): limiar 4 remove 89% da
  // bibliografia sem descartar um único parágrafo de corpo. Com 6, só 56% da bibliografia era
  // removida — e uma lista de referências em linha corrida (que casa "treatment", "dogs",
  // "lymphoma" nos títulos) passava inteira para o modelo.
  return densidade >= 4;
}

// Um trecho tem conteúdo clínico quando traz conduta, desfecho, número ou medida — e não
// apenas citação. Serve para distinguir "o filtro apagou o artigo por engano" (ruim) de
// "este documento é mesmo só uma lista de referências" (aí esvaziar está certo).
function temConteudoClinico(texto) {
  const t = String(texto || '');
  if (t.trim().length < 60) return false;
  // Se o trecho inteiro é bibliografia, não serve — e isso é decidido pelos sinais do TREINO
  // de citação, não por linha (uma lista pode vir numa única linha corrida).
  if (trechoEBibliografia(t)) return false;
  // Passo 1: tira as linhas que são citação. Um título de referência cita "dogs", "lymphoma"
  // e "CHOP" e parece frase clínica — é por isso que a decisão não pode ser tomada no texto cru.
  const linhas = t.split(/\n/).filter(l => l.trim());
  const corpo = linhas.filter(l => !linhaPareceReferencia(l)).join('\n').trim();
  if (corpo.length < 60) return false;
  // Passo 2: o que sobrou é prosa clínica?
  const frases = corpo.split(/(?<=[.!?])\s+/).filter(f => f.trim().length > 25);
  const marcadores = RE_TERMO_CLINICO;
  const comClinica = frases.filter(f => marcadores.test(f)).length;
  const comNumero = frases.filter(f => /\d/.test(f)).length;
  if (comClinica >= 2) return true;
  if (comClinica >= 1 && comNumero >= 1) return true;
  return corpo.length > t.length * 0.4 && frases.length >= 2;
}

function separarBibliografia(texto) {
  if (!texto) return { corpo: '', refs: '', corteConfiavel: false };
  const bruto = String(texto);
  // 1) Se existe um cabeçalho de referências na METADE FINAL do documento, corta ali.
  //    (Na metade final de propósito: "Referências" citado no meio do texto não deve cortar.)
  //    O critério de aceitação NÃO é a posição do cabeçalho (num artigo real a bibliografia pode
  //    ser 80% do texto e começar cedo): é o CONTEÚDO depois dele se parecer com bibliografia.
  const re = new RegExp(CABECALHO_REFS.source, 'gim');
  let m;
  // Entre os cabeçalhos aceitáveis, escolhe o MAIS PROFUNDO. Um artigo pode citar
  // "References" no meio (numa seção, numa tabela) e o corte no primeiro deles decepava o
  // corpo: medido num artigo real, sobravam 42 trechos de 181. A bibliografia é a última.
  let melhor = null;
  while ((m = re.exec(bruto)) !== null) {
    const corpo = bruto.slice(0, m.index);
    const refs = bruto.slice(m.index);
    if (refs.length < bruto.length * 0.08) continue;          // cauda curta demais: não é bibliografia
    const linhas = refs.split(/\n+/).filter(l => l.trim());
    if (linhas.length < 3) continue;
    // A aceitação NÃO pode depender de reconhecer linha a linha: a própria linha do cabeçalho
    // ("REFERENCES") não parece referência, e a bibliografia real vem quebrada em várias linhas
    // por citação. Medido em 18 artigos, era por isso que 13 tinham o corte recusado.
    // A densidade de sinal de citação separa com folga: corpo no máximo 0,9 por mil caracteres,
    // bibliografia com mediana 10,6.
    if (densidadeCitacao(refs) >= 4) melhor = { corpo, refs, corteConfiavel: true };
  }
  if (melhor) return melhor;
  let corte = -1;
  // 2) Sem cabeçalho confiável: remove as linhas soltas que claramente são citação,
  //    mantendo o resto (um artigo pode ter referência no rodapé de cada página).
  const linhas = bruto.split(/\n/);
  const mantidas = [];
  const descartadas = [];
  for (const l of linhas) {
    if (linhaPareceReferencia(l) && l.trim().length < 400) descartadas.push(l);
    else mantidas.push(l);
  }
  // Proteção: se o filtro fosse levar mais de metade do texto, ele está errado — mantém tudo.
  if (descartadas.join('').length > bruto.length * 0.5) return { corpo: bruto, refs: '', corteConfiavel: false };
  // Remocao de linha solta NAO e corte estrutural: o documento segue misturado e o trecho
  // ainda precisa ser julgado.
  return { corpo: mantidas.join('\n'), refs: descartadas.join('\n'), corteConfiavel: false };
}

// Registra na ficha por que este material ficou fora do índice. É o que tira o documento da
// fila — sem isso ele é escolhido de novo em toda rodada e a indexação do acervo para.
async function marcarDispensa(docId, motivo) {
  try {
    await pool.query(`
      INSERT INTO doc_metadata (doc_id, sem_indexacao_motivo, catalogued_at)
      VALUES ($1,$2,now())
      ON CONFLICT (doc_id) DO UPDATE SET sem_indexacao_motivo=$2
    `, [docId, motivo]);
    invalidateMetaCache();
  } catch (e) {
    console.error('Indexação: não consegui registrar a dispensa de', docId, e.message);
  }
}

async function indexDocument(doc) {
  if (!useDb || !pgvectorReady || !embeddingConfigured()) return 0;
  const { corpo, refs, corteConfiavel } = separarBibliografia(doc.text);
  // Trava de segurança: se o corte deixou menos de um quarto do texto, o filtro errou o alvo
  // (artigo com estrutura incomum). Nesse caso indexa o texto inteiro — melhor índice ruim do
  // que índice sem o conteúdo clínico, que é o que deixaria o aluno sem resposta.
  // Documento que é essencialmente lista de referências não serve para responder nada:
  // não entra no índice. Antes ele entrava inteiro e ocupava as primeiras posições da busca.
  if (!temConteudoClinico(doc.text)) {
    const motivo = String(doc.text || '').trim().length < 200
      ? 'texto muito curto para indexar (' + String(doc.text || '').trim().length + ' caracteres)'
      : 'sem conteúdo clínico (só referências)';
    await marcarDispensa(doc.id, motivo);
    console.warn('Indexação: ' + doc.name + ' — dispensado: ' + motivo + '.');
    return 0;
  }
  // DECISAO ESTRUTURAL (medida em 13 artigos reais): um trecho de 1.200 caracteres nao tem
  // informacao suficiente para dizer se e prosa clinica ou lista de citacao — o documento tem.
  // Julgar trecho a trecho errava nos dois sentidos ao mesmo tempo: reprovava 17% do corpo
  // real E deixava passar 45% das referencias. Entao:
  //   · corte de bibliografia CONFIAVEL -> indexa o corpo inteiro. Dentro do corpo o trecho e
  //     clinico por construcao, e as referencias ja estao fora. Nao se julga trecho.
  //   · sem corte confiavel -> o documento esta misturado; ai sim o portao por trecho age,
  //     porque e o unico recurso disponivel.
  const temCorte = corteConfiavel && corpo.length >= Math.max(200, doc.text.length * 0.15);
  let trechos;
  if (temCorte) {
    trechos = chunkText(corpo);
    console.log('Indexação: ' + doc.name + ' — bibliografia separada por estrutura (' +
      refs.length + ' caracteres fora do índice, ' + trechos.length + ' trechos do corpo).');
  } else {
    // Sem corte: o portao por trecho protege o que da, e o que ele nao pega e aceito — melhor
    // um trecho de referencia a mais do que um acervo que perde um quinto do conteudo clinico.
    trechos = chunkText(doc.text).filter(t => temConteudoClinico(t));
  }
  // Este era o caminho silencioso: devolvia 0 sem erro, o documento voltava à fila para sempre
  // e o painel não mostrava nada, porque tecnicamente não houve falha.
  if (!trechos.length) {
    const motivo = 'texto não gerou nenhum trecho indexável (' +
      String(doc.text || '').trim().length + ' caracteres)';
    await marcarDispensa(doc.id, motivo);
    console.warn('Indexação: ' + doc.name + ' — dispensado: ' + motivo + '.');
    return 0;
  }
  const vetores = await embedTexts(trechos, 'document');
  await pool.query('DELETE FROM doc_chunks WHERE doc_id=$1', [doc.id]);
  const LOTE = 25;   // inserção em bloco: menos ida e volta ao banco
  for (let i = 0; i < trechos.length; i += LOTE) {
    const valores = [];
    const params = [];
    let p = 1;
    for (let j = i; j < Math.min(i + LOTE, trechos.length); j++) {
      valores.push('($' + p++ + ',$' + p++ + ',$' + p++ + ',$' + p++ + ',$' + p++ + '::vector,$' + p++ + ')');
      params.push('ch-' + crypto.randomBytes(8).toString('hex'), doc.id, j, trechos[j], JSON.stringify(vetores[j]), EMBEDDING_MODEL);
    }
    await pool.query(`INSERT INTO doc_chunks (id, doc_id, ord, text, embedding, modelo) VALUES ${valores.join(',')}`, params);
  }
  return trechos.length;
}

async function getIndexStatus() {
  const base = {
    pgvector: Boolean(pgvectorReady), configured: embeddingConfigured(),
    provider: EMBEDDING_PROVIDER, model: EMBEDDING_MODEL, dim: EMBEDDING_DIM,
    total: 0, indexed: 0, chunks: 0
  };
  if (!useDb) return base;
  const t = await pool.query('SELECT COUNT(*)::int AS c FROM docs');
  base.total = t.rows[0].c;
  if (pgvectorReady) {
    const c = await pool.query('SELECT COUNT(*)::int AS n, COUNT(DISTINCT doc_id)::int AS d FROM doc_chunks WHERE embedding IS NOT NULL');
    base.chunks = c.rows[0].n;
    base.indexed = c.rows[0].d;
    const d = await pool.query(`SELECT COUNT(*)::int AS c FROM doc_metadata WHERE sem_indexacao_motivo IS NOT NULL`);
    base.dispensados = d.rows[0].c;
  }
  return base;
}

async function getDocsWithoutChunks(limit) {
  if (!useDb || !pgvectorReady) return [];
  const { rows } = await pool.query(`
    SELECT d.id, d.name, d.text FROM docs d
    LEFT JOIN (SELECT DISTINCT doc_id FROM doc_chunks) c ON c.doc_id = d.id
    LEFT JOIN doc_metadata m ON m.doc_id = d.id
    WHERE c.doc_id IS NULL AND m.sem_indexacao_motivo IS NULL
    ORDER BY d.created_at ASC
    LIMIT $1
  `, [limit]);
  return rows;
}

let _docsCache = null;
let _docsCacheAt = 0;
const DOCS_CACHE_TTL_MS = 10 * 60 * 1000;

async function loadDocs() {
  if (useDb) {
    if (_docsCache && (Date.now() - _docsCacheAt) < DOCS_CACHE_TTL_MS) return _docsCache;
    const { rows } = await pool.query('SELECT id, name, text FROM docs ORDER BY created_at ASC');
    _docsCache = rows;
    _docsCacheAt = Date.now();
    return rows;
  }
  return JSON.parse(fs.readFileSync(DOCS_PATH, 'utf8'));
}
function invalidateDocsCache() { _docsCache = null; }

async function addDoc(name, text) {
  const id = 'doc-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');
  if (useDb) {
    await pool.query('INSERT INTO docs (id, name, text) VALUES ($1,$2,$3)', [id, name, text]);
    invalidateDocsCache();
    return id;
  }
  const docs = JSON.parse(fs.readFileSync(DOCS_PATH, 'utf8'));
  docs.push({ id, name, text });
  fs.writeFileSync(DOCS_PATH, JSON.stringify(docs, null, 2));
  return id;
}
async function deleteDoc(id) {
  if (useDb) {
    await pool.query('DELETE FROM docs WHERE id=$1', [id]);
    invalidateDocsCache();
    return;
  }
  let docs = JSON.parse(fs.readFileSync(DOCS_PATH, 'utf8'));
  docs = docs.filter(d => d.id !== id);
  fs.writeFileSync(DOCS_PATH, JSON.stringify(docs, null, 2));
}

// ---- Alunos ----
function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}
function loadStudentsFile() {
  if (!fs.existsSync(STUDENTS_PATH)) return [];
  return JSON.parse(fs.readFileSync(STUDENTS_PATH, 'utf8'));
}
function saveStudentsFile(students) {
  fs.writeFileSync(STUDENTS_PATH, JSON.stringify(students, null, 2));
}

async function loadStudents() {
  if (useDb) {
    const { rows } = await pool.query('SELECT id, name, email, phone, password_set AS "passwordSet", salt, hash, last_login AS "lastLogin", COALESCE(login_count,0) AS "loginCount", created_at AS "createdAt", COALESCE(plan,\'mentoria\') AS plan, COALESCE(free_exams_used,0) AS "freeExamsUsed", COALESCE(email_verified,true) AS "emailVerified", COALESCE(source,\'convite\') AS source, plan_until AS "planUntil", billing_status AS "billingStatus", billing_overdue_since AS "billingOverdueSince", crmv, crmv_uf AS "crmvUf", access_status AS "accessStatus", access_note AS "accessNote" FROM students ORDER BY created_at ASC');
    return rows;
  }
  return loadStudentsFile();
}

// Cria um "convite" — nome + e-mail, ainda sem senha. O aluno define a senha
// dele mesmo na tela de "Primeiro acesso".
function normalizePhone(phone) {
  return (phone || '').replace(/\D/g, ''); // só dígitos, para comparar com o formato que o WhatsApp envia
}

async function inviteStudent(name, email, phone) {
  const emailNorm = email.trim().toLowerCase();
  const phoneNorm = phone ? normalizePhone(phone) : null;
  const id = 'aluno-' + Date.now();
  if (useDb) {
    const existing = await pool.query('SELECT id, name, source, plan FROM students WHERE email=$1', [emailNorm]);
    if (existing.rows.length) {
      // Pessoa que já se cadastrou sozinha (plano Grátis) e agora entrou na mentoria: promove a conta, sem apagar nada.
      if (existing.rows[0].source === 'cadastro' && existing.rows[0].plan !== 'mentoria') {
        await pool.query(`UPDATE students SET plan='mentoria', phone=COALESCE($2, phone) WHERE id=$1`, [existing.rows[0].id, phoneNorm]);
        return { id: existing.rows[0].id, name: existing.rows[0].name, email: emailNorm, phone: phoneNorm, promoted: true };
      }
      throw new Error('Já existe um convite ou conta com esse e-mail.');
    }
    await pool.query('INSERT INTO students (id, name, email, phone, password_set) VALUES ($1,$2,$3,$4,false)', [id, name, emailNorm, phoneNorm]);
    return { id, name, email: emailNorm, phone: phoneNorm };
  }
  const students = loadStudentsFile();
  if (students.some(s => s.email === emailNorm)) throw new Error('Já existe um convite ou conta com esse e-mail.');
  const student = { id, name, email: emailNorm, phone: phoneNorm, passwordSet: false, salt: null, hash: null };
  students.push(student);
  saveStudentsFile(students);
  return student;
}

async function getStudentByPhone(phone) {
  const phoneNorm = normalizePhone(phone);
  if (!phoneNorm) return null;
  if (useDb) {
    const { rows } = await pool.query('SELECT id, name, phone FROM students WHERE phone=$1', [phoneNorm]);
    return rows[0] || null;
  }
  const student = loadStudentsFile().find(s => normalizePhone(s.phone) === phoneNorm);
  return student || null;
}

// Primeiro acesso: o aluno define a própria senha para um convite existente.
async function setStudentPassword(email, password) {
  const emailNorm = (email || '').trim().toLowerCase();
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = hashPassword(password, salt);
  if (useDb) {
    const { rows } = await pool.query('SELECT * FROM students WHERE email=$1', [emailNorm]);
    const student = rows[0];
    if (!student) throw new Error('E-mail não encontrado. Peça um convite para a mentora.');
    if (student.password_set) throw new Error('Essa conta já tem senha. Use "Entrar", ou peça para a mentora resetar o acesso.');
    await pool.query('UPDATE students SET salt=$1, hash=$2, password_set=true WHERE id=$3', [salt, hash, student.id]);
    return { id: student.id, name: student.name, email: emailNorm };
  }
  const students = loadStudentsFile();
  const student = students.find(s => s.email === emailNorm);
  if (!student) throw new Error('E-mail não encontrado. Peça um convite para a mentora.');
  if (student.passwordSet) throw new Error('Essa conta já tem senha. Use "Entrar", ou peça para a mentora resetar o acesso.');
  student.salt = salt;
  student.hash = hash;
  student.passwordSet = true;
  saveStudentsFile(students);
  return student;
}

async function verifyStudent(email, password) {
  const emailNorm = (email || '').trim().toLowerCase();
  let student;
  if (useDb) {
    const { rows } = await pool.query('SELECT * FROM students WHERE email=$1', [emailNorm]);
    student = rows[0] ? { id: rows[0].id, name: rows[0].name, passwordSet: rows[0].password_set, salt: rows[0].salt, hash: rows[0].hash, emailVerified: rows[0].email_verified !== false } : null;
  } else {
    student = loadStudentsFile().find(s => s.email === emailNorm);
  }
  if (!student || !student.passwordSet) return null;
  const hash = hashPassword(password || '', student.salt);
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(student.hash, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return student;
}

// Mentora "reseta" o acesso (ex: aluno esqueceu a senha): volta o status para
// "convite pendente", sem apagar o cadastro. O aluno faz "Primeiro acesso" de novo.
async function resetStudentPassword(id) {
  if (useDb) {
    const { rowCount } = await pool.query('UPDATE students SET password_set=false, salt=NULL, hash=NULL WHERE id=$1', [id]);
    if (!rowCount) throw new Error('Aluno não encontrado.');
    return;
  }
  const students = loadStudentsFile();
  const student = students.find(s => s.id === id);
  if (!student) throw new Error('Aluno não encontrado.');
  student.passwordSet = false;
  student.salt = null;
  student.hash = null;
  saveStudentsFile(students);
}

async function deleteStudent(id) {
  if (useDb) {
    await pool.query('DELETE FROM students WHERE id=$1', [id]);
    return;
  }
  let students = loadStudentsFile();
  students = students.filter(s => s.id !== id);
  saveStudentsFile(students);
}

// ---- Conversas salvas (historico persistente por aluno, como no Claude) ----
async function listConversations(studentId, historyDays = 0) {
  if (!useDb) return [];
  const { rows } = historyDays > 0
    ? await pool.query(
        `SELECT id, title, updated_at FROM conversations WHERE student_id=$1 AND updated_at > now() - make_interval(days => $2) ORDER BY updated_at DESC`,
        [studentId, historyDays])
    : await pool.query('SELECT id, title, updated_at FROM conversations WHERE student_id=$1 ORDER BY updated_at DESC', [studentId]);
  return rows;
}
async function createConversation(studentId) {
  const id = 'conv-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');
  if (!useDb) return id;
  await pool.query('INSERT INTO conversations (id, student_id, title) VALUES ($1,$2,$3)', [id, studentId, null]);
  return id;
}
async function getConversationOwner(conversationId) {
  if (!useDb) return null;
  const { rows } = await pool.query('SELECT student_id FROM conversations WHERE id=$1', [conversationId]);
  return rows[0] ? rows[0].student_id : null;
}
async function deleteConversation(conversationId) {
  if (!useDb) return;
  await pool.query('DELETE FROM conversations WHERE id=$1', [conversationId]);
}
async function loadConversationMessages(conversationId) {
  if (!useDb) return [];
  const { rows } = await pool.query(
    'SELECT role, content FROM messages WHERE conversation_id=$1 ORDER BY created_at ASC',
    [conversationId]
  );
  return rows;
}
async function appendMessage(conversationId, role, content, { tier, sourceDocIds, stopReason } = {}) {
  if (!useDb) return;
  const id = 'msg-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');
  await pool.query(
    'INSERT INTO messages (id, conversation_id, role, content, tier, source_doc_ids, stop_reason) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [id, conversationId, role, content, tier || null, sourceDocIds && sourceDocIds.length ? JSON.stringify(sourceDocIds) : null, stopReason || null]
  );
  await pool.query('UPDATE conversations SET updated_at = now() WHERE id=$1', [conversationId]);
}
async function recordLogin(studentId) {
  if (!useDb) return;
  await pool.query('UPDATE students SET last_login = now(), login_count = COALESCE(login_count,0) + 1 WHERE id=$1', [studentId]);
}
async function maybeSetConversationTitle(conversationId, question) {
  if (!useDb || !question) return;
  const { rows } = await pool.query('SELECT title FROM conversations WHERE id=$1', [conversationId]);
  if (rows[0] && !rows[0].title) {
    const title = question.length > 60 ? question.slice(0, 57) + '...' : question;
    await pool.query('UPDATE conversations SET title=$1 WHERE id=$2', [title, conversationId]);
  }
}

// ---------- Sessões simples (cookie httpOnly + memória do servidor) ----------
// Observação: sessões ficam na memória do processo. Se o servidor reiniciar,
// todo mundo precisa logar de novo — isso é aceitável para um programa pequeno.
const sessions = new Map(); // sessionId -> { studentId, name, expires }
const SESSION_COOKIE = 'oncoway_session';
const SESSION_DURATION_MS = 1000 * 60 * 60 * 24 * 30; // 30 dias

function parseCookies(req) {
  const header = req.headers.cookie;
  const out = {};
  if (!header) return out;
  header.split(';').forEach(part => {
    const idx = part.indexOf('=');
    if (idx === -1) return;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  });
  return out;
}
function createSession(student, res, req) {
  const sessionId = crypto.randomBytes(24).toString('hex');
  sessions.set(sessionId, { studentId: student.id, name: student.name, expires: Date.now() + SESSION_DURATION_MS, history: [] });
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${sessionId}; HttpOnly; Path=/; Max-Age=${SESSION_DURATION_MS / 1000}; SameSite=Lax${secure ? '; Secure' : ''}`);
}
function destroySession(req, res) {
  const cookies = parseCookies(req);
  const sid = cookies[SESSION_COOKIE];
  if (sid) sessions.delete(sid);
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; Path=/; Max-Age=0`);
}
function getSession(req) {
  const cookies = parseCookies(req);
  const sid = cookies[SESSION_COOKIE];
  if (!sid) return null;
  const session = sessions.get(sid);
  if (!session) return null;
  if (session.expires < Date.now()) { sessions.delete(sid); return null; }
  return session;
}

// ---------- Auth da mentora (Basic Auth simples, separado do login dos alunos) ----------
function requireAdmin(req, res, next) {
  if (!ADMIN_PASSWORD) {
    console.warn('ADMIN_PASSWORD não configurada — defina essa variável de ambiente para proteger o /admin.');
  }
  const auth = req.headers.authorization;
  if (auth) {
    const [, encoded] = auth.split(' ');
    const [user, pass] = Buffer.from(encoded || '', 'base64').toString().split(':');
    if (user === ADMIN_USER && pass === ADMIN_PASSWORD) return next();
  }
  res.set('WWW-Authenticate', 'Basic realm="Area da mentora"');
  return res.status(401).send('Acesso restrito à mentora.');
}

// ---------- Auth dos alunos (login individual por cookie de sessão) ----------
function requireStudentPage(req, res, next) {
  const session = getSession(req);
  if (session) { req.student = session; return next(); }
  return res.redirect('/login.html');
}
function requireStudentApi(req, res, next) {
  const session = getSession(req);
  if (session) { req.student = session; return next(); }
  return res.status(401).json({ error: 'not_authenticated' });
}

// ---------- Cadastro aberto, confirmação de e-mail e recuperação de senha ----------
// Envio de e-mail: Brevo (BREVO_API_KEY) ou Resend (RESEND_API_KEY). Se as duas existirem, usa o Brevo.
const BREVO_API_KEY = process.env.BREVO_API_KEY;
const BREVO_API_URL = process.env.BREVO_API_URL || 'https://api.brevo.com/v3/smtp/email';
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const RESEND_API_URL = process.env.RESEND_API_URL || 'https://api.resend.com/emails';
const MAIL_FROM = process.env.MAIL_FROM; // ex: "Oncoway <contato@vetjoicefaria.com>"
function mailProvider() { return BREVO_API_KEY ? 'brevo' : (RESEND_API_KEY ? 'resend' : null); }
function mailConfigured() { return Boolean(mailProvider() && MAIL_FROM); }
function parseFrom(from) {
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(from || '');
  return m ? { name: m[1].trim(), email: m[2].trim() } : { name: '', email: String(from || '').trim() };
}

async function sendMail({ to, subject, html, text }) {
  let r;
  if (mailProvider() === 'brevo') {
    const f = parseFrom(MAIL_FROM);
    r = await fetch(BREVO_API_URL, {
      method: 'POST',
      headers: { 'api-key': BREVO_API_KEY, 'Content-Type': 'application/json', 'accept': 'application/json' },
      body: JSON.stringify({ sender: f.name ? { name: f.name, email: f.email } : { email: f.email }, to: [{ email: to }], subject, htmlContent: html, textContent: text })
    });
  } else {
    r = await fetch(RESEND_API_URL, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: MAIL_FROM, to: [to], subject, html, text })
    });
  }
  if (!r.ok) {
    const body = await r.text().catch(() => '');
    throw new Error(`Falha ao enviar e-mail (${r.status}): ${body.slice(0, 200)}`);
  }
}
const escHtml = t => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function baseUrl(req) {
  if (process.env.APP_URL) return process.env.APP_URL.replace(/\/+$/, '');
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
  return `${proto}://${req.get('host')}`;
}
async function sendAuthMail(req, to, kind, name, link) {
  const cfg = await getSettings();
  const app = escHtml(cfg.appName);
  const templates = {
    verify: { subject: `Confirme seu e-mail — ${cfg.appName}`, intro: `Olá, ${escHtml(name)}! Falta só confirmar seu e-mail para ativar sua conta no ${app}.`, cta: 'Confirmar meu e-mail', note: 'O link vale por 24 horas. Se não foi você, ignore este e-mail.' },
    reset: { subject: `Redefinir sua senha — ${cfg.appName}`, intro: `Recebemos um pedido para redefinir a senha da sua conta no ${app}.`, cta: 'Criar nova senha', note: 'O link vale por 1 hora. Se não foi você, ignore este e-mail: sua senha continua a mesma.' }
  };
  const t = templates[kind];
  const html = `<div style="font-family:Arial,sans-serif;max-width:480px;margin:auto;color:#1E2A32"><h2 style="color:${escHtml(cfg.primaryColor)}">${app}</h2><p>${t.intro}</p><p><a href="${escHtml(link)}" style="display:inline-block;background:${escHtml(cfg.accentColor)};color:#fff;padding:12px 20px;border-radius:4px;text-decoration:none">${t.cta}</a></p><p style="font-size:13px;color:#4B5A61">${t.note}</p><p style="font-size:12px;color:#8a979d">Se o botão não funcionar, copie este endereço no navegador:<br>${escHtml(link)}</p></div>`;
  await sendMail({ to, subject: t.subject, html, text: `${t.intro.replace(/<[^>]+>/g, '')}\n\n${link}\n\n${t.note}` });
}
async function sendInfoMail(to, subject, bodyHtml) {
  const cfg = await getSettings();
  await sendMail({ to, subject: `${subject} — ${cfg.appName}`, html: `<div style="font-family:Arial,sans-serif;max-width:480px;margin:auto;color:#1E2A32"><h2 style="color:${escHtml(cfg.primaryColor)}">${escHtml(cfg.appName)}</h2>${bodyHtml}</div>`, text: bodyHtml.replace(/<[^>]+>/g, ' ') });
}

// Limite de tentativas em memória (suficiente para um servidor único).
const _rate = new Map();
function rateLimit(key, max, windowMs) {
  const now = Date.now();
  const arr = (_rate.get(key) || []).filter(t => now - t < windowMs);
  if (arr.length >= max) { _rate.set(key, arr); return false; }
  arr.push(now); _rate.set(key, arr);
  return true;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of _rate) { if (!v.some(t => now - t < 3600000)) _rate.delete(k); } }, 600000).unref();

const access = require('./access')({ app, pool, useDb, requireAdmin, requireStudentApi, rateLimit, sendInfoMail, getSettings, escHtml });

const sha256 = t => crypto.createHash('sha256').update(t).digest('hex');
async function createAuthToken(studentId, kind, ttlMs) {
  const raw = crypto.randomBytes(32).toString('hex');
  await pool.query('UPDATE auth_tokens SET used_at = now() WHERE student_id=$1 AND kind=$2 AND used_at IS NULL', [studentId, kind]);
  await pool.query('INSERT INTO auth_tokens (token_hash, student_id, kind, expires_at) VALUES ($1,$2,$3,$4)', [sha256(raw), studentId, kind, new Date(Date.now() + ttlMs)]);
  return raw;
}
async function consumeAuthToken(raw, kind) {
  if (!raw || typeof raw !== 'string' || raw.length > 200) return null;
  const { rows } = await pool.query(
    'UPDATE auth_tokens SET used_at = now() WHERE token_hash=$1 AND kind=$2 AND used_at IS NULL AND expires_at > now() RETURNING student_id',
    [sha256(raw), kind]);
  return rows[0] ? rows[0].student_id : null;
}
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const GENERIC_SENT = 'Se o e-mail estiver correto, enviamos as instruções. Confira também a caixa de spam.';

function simplePage(title, bodyHtml) {
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escHtml(title)}</title>
<style>body{margin:0;background:#F1F3EE;font-family:Arial,sans-serif;color:#1E2A32;line-height:1.6}.c{max-width:680px;margin:40px auto;padding:28px;background:#fff;border:1px solid #CBD3C4;border-top:3px solid #5C8374}h1{font-size:22px;color:#223449}a{color:#3F5C50}p{margin:10px 0}</style></head><body><div class="c"><h1>${escHtml(title)}</h1>${bodyHtml}</div></body></html>`;
}
function textToHtml(t) { return String(t).split(/\n{2,}/).map(p => `<p>${escHtml(p).replace(/\n/g, '<br>')}</p>`).join(''); }

app.get('/termos', async (req, res) => { const c = await getSettings(); res.send(simplePage('Termos de uso', textToHtml(c.termsText) + '<p><a href="/login.html">Voltar</a></p>')); });
app.get('/privacidade', async (req, res) => { const c = await getSettings(); res.send(simplePage('Política de privacidade', textToHtml(c.privacyText) + '<p><a href="/login.html">Voltar</a></p>')); });

// Criar conta (plano Grátis). Resposta sempre genérica, para não revelar quais e-mails já existem.
app.post('/api/signup', async (req, res) => {
  try {
    const { name, email, password, acceptTerms, website } = req.body || {};
    const prof = access.parseProfile(req.body);
    if (website) return res.json({ ok: true, message: GENERIC_SENT }); // honeypot: robôs preenchem
    const cfg = await getSettings();
    if (cfg.signupOpen !== 'sim' || !useDb) return res.status(403).json({ error: 'O cadastro ainda não está aberto.' });
    if (!mailConfigured()) return res.status(503).json({ error: 'O cadastro está temporariamente indisponível.' });
    const nm = String(name || '').trim(), em = String(email || '').trim().toLowerCase(), pw = String(password || '');
    if (nm.length < 2 || nm.length > 80) return res.status(400).json({ error: 'Informe seu nome.' });
    if (!EMAIL_RE.test(em) || em.length > 160) return res.status(400).json({ error: 'E-mail inválido.' });
    if (pw.length < 8 || pw.length > 128) return res.status(400).json({ error: 'A senha precisa ter entre 8 e 128 caracteres.' });
    if (acceptTerms !== true) return res.status(400).json({ error: 'É preciso aceitar os termos de uso e a política de privacidade.' });
    if (prof.error) return res.status(400).json({ error: prof.error });
    // limite só para tentativas válidas (as que gastariam e-mail): 8 por hora por IP, 3 por e-mail
    if (!rateLimit('signup:' + req.ip, 8, 3600000)) return res.status(429).json({ error: 'Muitas tentativas. Tente novamente mais tarde.' });
    if (!rateLimit('signup-mail:' + em, 3, 3600000)) return res.json({ ok: true, message: GENERIC_SENT });

    const existing = await pool.query('SELECT id, name, password_set FROM students WHERE email=$1', [em]);
    const root = baseUrl(req);
    if (!existing.rows.length) {
      const id = 'u-' + crypto.randomBytes(8).toString('hex');
      const salt = crypto.randomBytes(16).toString('hex');
      await pool.query(
        `INSERT INTO students (id, name, email, password_set, salt, hash, plan, source, email_verified, terms_accepted_at, crmv, crmv_uf, access_status)
         VALUES ($1,$2,$3,true,$4,$5,'gratis','cadastro',false,now(),$6,$7,$8)`, [id, nm, em, salt, hashPassword(pw, salt), prof.crmv, prof.uf, prof.status]);
      if (prof.proof) await access.saveProof(id, prof.proof);
      const token = await createAuthToken(id, 'verify', 24 * 3600000);
      await sendAuthMail(req, em, 'verify', nm, `${root}/verificar?token=${token}`);
      billing.applyPendingFor(em).catch(e => console.error('billing pendente:', e.message));
    } else if (existing.rows[0].password_set) {
      await sendInfoMail(em, 'Você já tem uma conta', `<p>Alguém (provavelmente você) tentou criar uma conta com este e-mail, mas ele já está cadastrado.</p><p><a href="${escHtml(root)}/login.html">Entrar</a> · Esqueceu a senha? Use "Esqueci minha senha" na tela de entrada.</p>`);
    } else {
      await sendInfoMail(em, 'Seu convite está esperando', `<p>Este e-mail já foi convidado pela mentora. Na tela de entrada, use a aba <b>Primeiro acesso</b> para criar sua senha.</p><p><a href="${escHtml(root)}/login.html">Abrir o app</a></p>`);
    }
    res.json({ ok: true, message: GENERIC_SENT });
  } catch (e) { console.error('signup:', e.message); res.status(500).json({ error: 'Não foi possível concluir agora. Tente novamente.' }); }
});

app.get('/verificar', async (req, res) => {
  try {
    if (!useDb) return res.status(404).end();
    const studentId = await consumeAuthToken(String(req.query.token || ''), 'verify');
    if (!studentId) return res.status(400).send(simplePage('Link inválido ou expirado', '<p>Este link de confirmação não vale mais. Entre com seu e-mail e senha e peça um novo link.</p><p><a href="/login.html">Ir para a entrada</a></p>'));
    await pool.query('UPDATE students SET email_verified=true WHERE id=$1', [studentId]);
    const { rows } = await pool.query('SELECT id, name, email, access_status FROM students WHERE id=$1', [studentId]);
    if (rows[0] && rows[0].access_status === 'pending') access.notifyMentor(rows[0].name, rows[0].email);
    createSession(rows[0], res, req);
    await recordLogin(rows[0].id);
    res.redirect('/');
  } catch (e) { console.error('verificar:', e.message); res.status(500).send(simplePage('Erro', '<p>Não foi possível confirmar agora. Tente novamente.</p>')); }
});

app.post('/api/resend-verification', async (req, res) => {
  try {
    const em = String((req.body || {}).email || '').trim().toLowerCase();
    if (!useDb || !mailConfigured() || !EMAIL_RE.test(em)) return res.json({ ok: true, message: GENERIC_SENT });
    if (!rateLimit('resend-ip:' + req.ip, 10, 3600000) || !rateLimit('resend:' + em, 3, 3600000)) return res.json({ ok: true, message: GENERIC_SENT });
    const { rows } = await pool.query(`SELECT id, name FROM students WHERE email=$1 AND email_verified=false AND source='cadastro'`, [em]);
    if (rows[0]) { const token = await createAuthToken(rows[0].id, 'verify', 24 * 3600000); await sendAuthMail(req, em, 'verify', rows[0].name, `${baseUrl(req)}/verificar?token=${token}`); }
    res.json({ ok: true, message: GENERIC_SENT });
  } catch (e) { console.error('resend:', e.message); res.json({ ok: true, message: GENERIC_SENT }); }
});

app.post('/api/forgot', async (req, res) => {
  try {
    const em = String((req.body || {}).email || '').trim().toLowerCase();
    if (!useDb || !mailConfigured() || !EMAIL_RE.test(em)) return res.json({ ok: true, message: GENERIC_SENT });
    if (!rateLimit('forgot-ip:' + req.ip, 10, 3600000) || !rateLimit('forgot:' + em, 3, 3600000)) return res.json({ ok: true, message: GENERIC_SENT });
    const { rows } = await pool.query('SELECT id, name FROM students WHERE email=$1 AND password_set=true', [em]);
    if (rows[0]) { const token = await createAuthToken(rows[0].id, 'reset', 3600000); await sendAuthMail(req, em, 'reset', rows[0].name, `${baseUrl(req)}/redefinir?token=${token}`); }
    res.json({ ok: true, message: GENERIC_SENT });
  } catch (e) { console.error('forgot:', e.message); res.json({ ok: true, message: GENERIC_SENT }); }
});

app.get('/redefinir', (req, res) => { res.sendFile(path.join(__dirname, 'public', 'reset.html')); });

app.post('/api/reset', async (req, res) => {
  try {
    if (!useDb) return res.status(404).end();
    if (!rateLimit('reset:' + req.ip, 20, 3600000)) return res.status(429).json({ error: 'Muitas tentativas. Tente novamente mais tarde.' });
    const { token, password } = req.body || {};
    const pw = String(password || '');
    if (pw.length < 8 || pw.length > 128) return res.status(400).json({ error: 'A senha precisa ter entre 8 e 128 caracteres.' });
    const studentId = await consumeAuthToken(String(token || ''), 'reset');
    if (!studentId) return res.status(400).json({ error: 'Este link não vale mais. Peça um novo em "Esqueci minha senha".' });
    const salt = crypto.randomBytes(16).toString('hex');
    await pool.query('UPDATE students SET salt=$1, hash=$2, password_set=true, email_verified=true WHERE id=$3', [salt, hashPassword(pw, salt), studentId]);
    // encerra sessões antigas dessa conta
    for (const [sid, sess] of sessions) { if (sess.studentId === studentId) sessions.delete(sid); }
    const { rows } = await pool.query('SELECT id, name FROM students WHERE id=$1', [studentId]);
    createSession(rows[0], res, req);
    await recordLogin(studentId);
    res.json({ ok: true });
  } catch (e) { console.error('reset:', e.message); res.status(500).json({ error: 'Não foi possível redefinir agora.' }); }
});

// O próprio usuário apaga a conta (LGPD): remove conversas, uso e cadastro.
app.post('/api/me/delete', requireStudentApi, async (req, res) => {
  try {
    if (!useDb) return res.status(400).json({ error: 'Indisponível.' });
    const { rows } = await pool.query('SELECT email FROM students WHERE id=$1', [req.student.studentId]);
    if (!rows[0]) return res.status(404).json({ error: 'Conta não encontrada.' });
    const ok = await verifyStudent(rows[0].email, (req.body || {}).password);
    if (!ok) return res.status(403).json({ error: 'Senha incorreta.' });
    await deleteStudent(req.student.studentId);
    destroySession(req, res);
    res.json({ ok: true });
  } catch (e) { console.error('delete account:', e.message); res.status(500).json({ error: 'Não foi possível excluir agora.' }); }
});

// Limpeza: contas criadas sozinhas e nunca confirmadas somem depois de 7 dias.
async function cleanupUnverified() {
  if (!useDb) return;
  try {
    await pool.query(`DELETE FROM students WHERE source='cadastro' AND email_verified=false AND created_at < now() - interval '7 days'`);
    await pool.query(`DELETE FROM auth_tokens WHERE expires_at < now() - interval '1 day'`);
  } catch (e) { console.error('cleanup:', e.message); }
}
setInterval(cleanupUnverified, 3600000).unref();

// Rotas públicas de login/cadastro (sem exigir sessão)
app.get('/api/branding', async (req, res) => {
  try { res.json(await getBranding()); }
  catch (e) { console.error(e); res.status(500).json({ error: 'branding' }); }
});

// Imagens de marca (públicas: o login precisa mostrar o logo antes do acesso).
app.get('/brand/:key', async (req, res) => {
  try {
    if (!validAssetKey(req.params.key)) return res.status(404).end();
    const a = await getAsset(req.params.key);
    if (!a && (req.params.key === 'icon192' || req.params.key === 'icon512')) {
      res.set('Cache-Control', 'public, max-age=3600');
      return res.sendFile(path.join(__dirname, 'public', 'icons', `default-${req.params.key.slice(4)}.png`));
    }
    if (!a) return res.status(404).end();
    res.set('Content-Type', a.mime);
    res.set('Cache-Control', 'public, max-age=86400');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    res.send(Buffer.from(a.data, 'base64'));
  } catch (e) { res.status(500).end(); }
});

// ---------- Tema compartilhado (/theme.css) ----------
// Uma única fonte de variáveis CSS para login, redefinição de senha, app dos alunos e painel admin.
// Inclui guarda de contraste: se a cor escolhida deixar o texto branco ilegível, escurece até ficar legível.
function _rgb(hex) { const n = parseInt(hex.slice(1), 16); return [n >> 16, (n >> 8) & 255, n & 255]; }
function _hex(c) { return '#' + c.map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join(''); }
function _lum(hex) { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; const [r, g, b] = _rgb(hex).map(f); return 0.2126 * r + 0.7152 * g + 0.0722 * b; }
function contrastOnWhite(hex) { return 1.05 / (_lum(hex) + 0.05); }
function darkenHex(hex, f) { return _hex(_rgb(hex).map(v => v * (1 - f))); }
// Escurece em passos até o texto branco ter contraste mínimo sobre a cor.
function ensureContrastWithWhite(hex, min) {
  let h = hex;
  for (let i = 0; i < 60 && contrastOnWhite(h) < min; i++) h = darkenHex(h, 0.03); // passos pequenos: preserva ao máximo o tom escolhido
  return h;
}
function buildTheme(cfg) {
  const D = DEFAULT_SETTINGS;
  const pick = (v, d) => (HEX.test(v || '') ? v : d);
  const navy = ensureContrastWithWhite(pick(cfg.primaryColor, D.primaryColor), 7);
  const sage = pick(cfg.accentColor, D.accentColor);
  // Com a cor padrão mantém exatamente o tom que as páginas já usavam (nenhuma mudança visual).
  const sageDark = sage.toLowerCase() === D.accentColor.toLowerCase() ? '#3F5C50' : ensureContrastWithWhite(darkenHex(sage, 0.25), 4.5);
  const r = { reto: '3px', suave: '8px', redondo: '14px' }[cfg.radius] || '3px';
  return { navy, sage, sageDark, r };
}
app.get('/theme.css', async (req, res) => {
  try {
    const t = buildTheme(await getSettings());
    const css = `:root{--navy:${t.navy};--sage:${t.sage};--sage-dark:${t.sageDark};--r:${t.r};}\n`;
    const etag = '"t-' + crypto.createHash('sha1').update(css).digest('hex').slice(0, 16) + '"';
    res.set('Content-Type', 'text/css; charset=utf-8');
    res.set('Cache-Control', 'no-cache'); // sempre revalida (304 quando nada mudou), então o PWA recebe a mudança logo
    res.set('ETag', etag);
    res.set('X-Content-Type-Options', 'nosniff');
    if (req.headers['if-none-match'] === etag) return res.status(304).end();
    res.send(css);
  } catch (e) { res.type('text/css').send('/* tema padrão */'); }
});

// ---------- PWA: app instalável no celular ----------
app.get('/manifest.webmanifest', async (req, res) => {
  try {
    const c = await getSettings();
    const v = await assetVersions();
    const icon = (k, size) => `/brand/${k}${v[k] ? '?v=' + v[k] : ''}`;
    const i192 = icon('icon192'), i512 = icon('icon512');
    res.set('Content-Type', 'application/manifest+json; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=300');
    res.send(JSON.stringify({
      id: '/', name: c.appName, short_name: c.appName.slice(0, 12), description: c.tagline, lang: 'pt-BR',
      start_url: '/', scope: '/', display: 'standalone', orientation: 'any',
      theme_color: c.primaryColor, background_color: '#F1F3EE', categories: ['medical', 'education'],
      icons: [
        { src: i192, sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: i512, sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: i512, sizes: '512x512', type: 'image/png', purpose: 'maskable' }
      ]
    }));
  } catch (e) { res.status(500).end(); }
});

// Service worker mínimo e seguro: não guarda nada em cache (para ninguém ver dados antigos ou de outra conta);
// só mostra uma página simples quando o aparelho está sem internet.
app.get('/sw.js', (req, res) => {
  res.set('Content-Type', 'application/javascript; charset=utf-8');
  res.set('Cache-Control', 'no-cache');
  res.send(`self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  if (e.request.mode !== 'navigate') return;
  e.respondWith(fetch(e.request).catch(() => new Response(
    '<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sem conexão</title></head>' +
    '<body style="font-family:sans-serif;text-align:center;padding:48px 24px;color:#1E2A32;background:#F1F3EE"><h2>Sem conexão</h2><p>Conecte-se à internet e tente de novo.</p><p><button onclick="location.reload()" style="padding:10px 18px;font-size:16px">Tentar de novo</button></p></body></html>',
    { headers: { 'Content-Type': 'text/html; charset=utf-8' } })));
});
`);
});

app.get('/instalar', (req, res) => { res.sendFile(path.join(__dirname, 'public', 'instalar.html')); });
app.get('/login.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.post('/api/login', async (req, res) => {
  const { email, password } = req.body;
  if (!rateLimit('login:' + req.ip + ':' + String(email || '').toLowerCase(), 20, 15 * 60000)) {
    return res.status(429).json({ error: 'Muitas tentativas. Aguarde alguns minutos e tente de novo.' });
  }
  const student = await verifyStudent(email, password);
  if (!student) return res.status(401).json({ error: 'E-mail ou senha inválidos.' });
  if (student.emailVerified === false) {
    return res.status(403).json({ error: 'Confirme seu e-mail para entrar. Enviamos um link quando você criou a conta.', needVerify: true });
  }
  createSession(student, res, req);
  await recordLogin(student.id);
  res.json({ ok: true, name: student.name });
});

app.post('/api/register', async (req, res) => {
  const { email, password } = req.body;
  if (!rateLimit('register:' + req.ip, 20, 3600000)) return res.status(429).json({ error: 'Muitas tentativas. Tente novamente mais tarde.' });
  if (!email || !password) return res.status(400).json({ error: 'E-mail e senha são obrigatórios.' });
  if (password.length < 6) return res.status(400).json({ error: 'A senha precisa ter pelo menos 6 caracteres.' });
  try {
    const student = await setStudentPassword(email, password);
    createSession(student, res, req);
    await recordLogin(student.id);
    res.json({ ok: true, name: student.name });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/logout', (req, res) => {
  destroySession(req, res);
  res.json({ ok: true });
});
// Modalidades do plano Assinante para a aba Planos do aluno.
app.get('/api/offers', access.requireApprovedApi, async (req, res) => {
  try {
    const cfg = await getSettings();
    const info = await getUsageInfo(req.student.studentId);
    const base = sanitizeOffers(cfg.planOffers).filter(o => o.active && o.link);
    const monthly = base.find(o => o.key === 'mensal') || base[0];
    const offers = base.map(o => {
      const price = parseFloat(o.price), perMonth = price / o.months;
      const ref = monthly ? parseFloat(monthly.price) : 0;
      const savePct = ref > 0 && o.months > 1 ? Math.max(0, Math.round(100 * (1 - perMonth / ref))) : 0;
      return { key: o.key, label: o.label, months: o.months, price, perMonth: Math.round(perMonth * 100) / 100, savePct, link: o.link, highlight: o.highlight };
    });
    const plans = JSON.parse(cfg.plans), a = plans.assinante;
    res.json({ plan: info ? info.plan : null, planLabel: info ? info.planLabel : '', offers, fallbackUrl: cfg.upgradeUrl || '',
      mentoriaUrl: cfg.mentoriaUrl || '', capacitacaoUrl: cfg.capacitacaoUrl || '',
      features: { questions: a.questions, exams: a.exams, whatsapp: a.whatsapp, historyDays: a.historyDays } });
  } catch (e) { console.error('offers:', e.message); res.status(500).json({ error: 'Não foi possível carregar.' }); }
});
app.get('/api/me', async (req, res) => {
  const session = getSession(req);
  if (!session) return res.status(401).json({ error: 'not_authenticated' });
  let usage = null;
  try { usage = usageSummary(await getUsageInfo(session.studentId)); } catch (e) { console.error(e.message); }
  let acc = { status: null, note: '' };
  try { acc = await access.accessState(session.studentId); } catch (e) { console.error(e.message); }
  res.json({ name: session.name, usage, access: acc.status ? { status: acc.status, note: acc.note } : null });
});

// Página principal e demais arquivos estáticos exigem login de aluno
app.get('/', requireStudentPage, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

// Corte do acervo em trechos pesquisáveis.
// ANTES (defeito encontrado em 12/11/2026): dividia só em linha em branco. Texto extraído
// de PDF muitas vezes não tem linha em branco entre parágrafos — então um artigo inteiro
// virava UM único trecho. Consequência: um artigo de 8.000 palavras entrava na busca como
// um bloco só, com score baixo (2 a 4), e o parágrafo que realmente respondia (a dose, o
// calendário) ficava invisível. Era por isso que o agente dizia "o acervo não cobre CHOP"
// tendo 5 artigos de CHOP dentro dele.
// AGORA: parágrafo primeiro; parágrafo grande é subdividido por frase; e cada trecho leva
// um pedaço do anterior (sobreposição) para não cortar um dado no meio.
const CHUNK_MAX = 1200;       // caracteres por trecho (~200 palavras)
const CHUNK_OVERLAP = 200;    // repetição entre trechos vizinhos

function chunkText(text) {
  if (!text) return [];
  const blocos = [];

  const empurra = (s) => {
    const t = String(s).trim();
    if (t.length > 20) blocos.push(t);
  };

  // 1) separa por parágrafo, mas também por linha simples longa — PDFs costumam ter
  //    quebra de linha a cada ~90 caracteres, e uma página inteira sem linha em branco.
  const paragrafos = text.split(/\n\s*\n/).flatMap(p =>
    p.split(/\n(?=[A-ZÀ-Ü0-9])/).length > 1 && p.length > CHUNK_MAX ? p.split(/\n/) : [p]
  );

  for (const p of paragrafos) {
    const limpo = p.replace(/\s+/g, ' ').trim();
    if (limpo.length <= CHUNK_MAX) { empurra(limpo); continue; }
    // 2) parágrafo maior que o limite: divide por frase
    const frases = limpo.match(/[^.!?]+[.!?]+\s*/g) || [limpo];
    let atual = '';
    for (let f of frases) {
      while (f.length > CHUNK_MAX) {              // frase gigante: corte seco
        const pedaco = f.slice(0, CHUNK_MAX);
        if (atual) { empurra(atual); atual = ''; }
        empurra(pedaco);
        f = f.slice(CHUNK_MAX - CHUNK_OVERLAP);
      }
      if ((atual + f).length > CHUNK_MAX) { empurra(atual); atual = f; }
      else atual += f;
    }
    empurra(atual);
  }

  // 3) sobreposição: cada trecho herda o fim do anterior, para um dado que caiu na
  //    divisa ainda aparecer em algum trecho inteiro.
  const comSobreposicao = [];
  for (let i = 0; i < blocos.length; i++) {
    if (i === 0) { comSobreposicao.push(blocos[i]); continue; }
    const cauda = blocos[i - 1].slice(-CHUNK_OVERLAP);
    comSobreposicao.push((cauda + ' ' + blocos[i]).trim());
  }
  return comSobreposicao;
}
function normalize(s) {
  return s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}
// Radical simples (só plural): "linfomas" e "linfoma" passam a casar, "protocolos" e
// "protocolo" também. Não é stemming de verdade — só o suficiente para o português, onde
// o plural em -s é a variação que mais quebra a busca por substring.
function radical(w) {
  if (w.length > 4 && w.endsWith('s')) return w.slice(0, -1);
  return w;
}
// ---------- Busca no acervo: constantes de relevância (patch 12/11/2026) ----------
// Palavras que aparecem em qualquer pergunta e não identificam assunto. Sem esta lista,
// "como" e "qual" contam como se fossem o tema e empatam documentos diferentes — foi o que
// trouxe "Disgerminoma em cadela" numa pergunta sobre neoplasia mamária ("como" casa dentro
// de "com-p-o-r-t-a-m-e-n-t-o").
const STOPWORDS = new Set([
  'qual', 'quais', 'como', 'quando', 'onde', 'para', 'uma', 'que', 'com',
  'dos', 'das', 'por', 'seu', 'sua', 'mais', 'menos', 'sobre', 'pode',
  'deve', 'seria', 'tem', 'ter', 'foi', 'sao', 'esta', 'ainda', 'entao',
  'tambem', 'fazer', 'usar', 'devo', 'posso', 'estou', 'aqui',
  'isso', 'esse', 'essa', 'este', 'vou', 'sem', 'nos', 'nas', 'aos'
]);

// Limiar de ENTRADA do trecho, contando só as palavras da pergunta que aparecem no texto.
// Antes era um único limiar de 6 aplicado ao score TOTAL — que incluía o bônus de metadado
// (+4 por tag). Resultado: um documento com ficha catalográfica precisava de 2 palavras no
// corpo, mas um documento SEM ficha precisava de 6. Era por isso que uma pergunta curta e
// precisa ("protocolo chop") não achava nada: o trecho casava as 2 palavras e ficava fora.
// Agora o limiar conta apenas casamento de TEXTO; o bônus de metadado continua no score.
const LIMIAR_TEXTO = 2;   // com 2+ palavras na pergunta, exige casar 2 no texto

// Quanto o assunto mais específico pode perder para ainda ser considerado. 0.75 = só entram
// documentos cujo assunto casa com ao menos 75% do tamanho do melhor assunto encontrado.
// É isto que impede o sarcoma esplênico de entrar numa pergunta de sarcoma de partes moles.
const CORTE_ESPECIFICIDADE = 0.75;



let _metaCache = null;
let _metaCacheAt = 0;
const META_CACHE_TTL_MS = 10 * 60 * 1000;

async function loadMetadataMap() {
  if (!useDb) return {};
  if (_metaCache && (Date.now() - _metaCacheAt) < META_CACHE_TTL_MS) return _metaCache;
  const { rows } = await pool.query('SELECT * FROM doc_metadata');
  const map = {};
  rows.forEach(r => {
    map[r.doc_id] = {
      tipo_neoplasia: r.tipo_neoplasia || [],
      topicos: r.topicos || [],
      palavras_chave: r.palavras_chave || [],
      resumo: r.resumo || '',
      tipo_documento: r.tipo_documento || '',
      // Filtro fino. As colunas passaram a existir de fato em 24/11/2026 — antes o código lia
      // campos que a tabela não tinha, então o filtro de espécie nunca funcionou.
      // Vazios, NÃO filtram nada (ver filtro de espécie em retrieveContext).
      especie: r.especie || '',
      local_anatomico: r.local_anatomico || '',
      referencia_completa: r.referencia_completa || '',
      autores: r.autores || '',
      ano: r.ano || '',
      revista: r.revista || '',
      doi: r.doi || ''
    };
  });
  _metaCache = map;
  _metaCacheAt = Date.now();
  return map;
}
function invalidateMetaCache() { _metaCache = null; }

// Documento de EXEMPLO/demonstração nunca deve responder aluno: é texto genérico semeado
// na primeira subida do sistema (docs.json), com doses didáticas e o aviso interno
// "NÃO usar como dose definitiva". Antes ele aparecia em toda pergunta de linfoma e ia
// parar no rodapé como "Fonte consultada: Protocolo CHOP (exemplo)".
const EH_EXEMPLO = /\b(exemplo|example|demonstra[cç][aã]o|placeholder|amostra)\b/i;

// ---------- Busca no acervo ----------
// Duas camadas, nesta ordem:
//   1. SEMÂNTICA (pgvector): acha o trecho pelo SENTIDO. "cachorro" encontra "dogs",
//      "como tratar" encontra "treatment". É a camada que resolve o problema real.
//   2. PALAVRA (retaguarda): mantida para quando não há vetor (acervo recém-subido, chave
//      ausente, extensão desligada) e para valorizar o trecho que tem o termo exato —
//      nome de droga, sigla e dose continuam achando pelo literal.
// A camada de palavra só varre o acervo inteiro quando NÃO existe vetor; com vetor, ela
// reordena apenas os trechos que a semântica já trouxe (custo desprezível por pergunta).

// Reordena por palavra um conjunto de trechos já obtido (usado quando há vetores).
function refinarPorPalavra(trechos, qWords) {
  return trechos.map(c => {
    const cNorm = normalize(c.text);
    let casou = 0;
    qWords.forEach(w => { if (cNorm.includes(w) || cNorm.includes(radical(w))) casou++; });
    const lex = qWords.length ? casou / qWords.length : 0;
    return { ...c, lex, score: 0.75 * (c.sim || 0) + 0.25 * lex };
  });
}

// Retaguarda completa: a busca por palavra original, intacta. Só roda sem vetores.
function buscaPorPalavra(query, docsReais, metaMap, qWords, qNorm, limite, topN) {
  const especificidade = {};
  const TAGS_DO_NOME = /\b(chop|lopp|uw-?25|uw-?19|linfoma|linfomas|mastocitoma|melanoma|osteossarcoma|hemangiossarcoma|sarcoma|carcinoma|adenocarcinoma|mama|mamaria|mamario|tireoide|esplenico|timoma|insulinoma|feocromocitoma)\b/gi;
  docsReais.forEach(d => {
    const meta = metaMap[d.id];
    const tags = [];
    if (meta) tags.push(...(meta.tipo_neoplasia || []), ...(meta.topicos || []), ...(meta.palavras_chave || []));
    (normalize(d.name).match(new RegExp(TAGS_DO_NOME.source, 'g')) || []).forEach(t => tags.push(t));
    let melhorTag = 0;
    tags.forEach(t => {
      const tag = normalize(String(t));
      if (tag.length > 3 && (qNorm.includes(tag) || qNorm.includes(radical(tag)))) melhorTag = Math.max(melhorTag, tag.length);
    });
    if (melhorTag === 0 && !meta) {
      const corpo = normalize(d.text.slice(0, 4000));
      ['linfoma','mastocitoma','melanoma','osteossarcoma','hemangiossarcoma','sarcoma',
       'carcinoma','adenocarcinoma','mama','mamaria','chop','lop','tireoide','timoma',
       'insulinoma','feocromocitoma'].forEach(t => {
        if (qNorm.includes(t) && corpo.includes(t)) melhorTag = Math.max(melhorTag, t.length);
      });
    }
    especificidade[d.id] = melhorTag;
  });

  const melhorAssunto = Math.max(0, ...Object.values(especificidade));
  const catalogados = docsReais.filter(d => metaMap[d.id]);
  const naoCatalogados = docsReais.filter(d => !metaMap[d.id]);
  if (melhorAssunto === 0 && naoCatalogados.length === 0) return [];

  const corte = melhorAssunto * CORTE_ESPECIFICIDADE;
  const permitidos = melhorAssunto === 0
    ? naoCatalogados.slice()
    : docsReais.filter(d => especificidade[d.id] >= corte || !metaMap[d.id]);

  const scored = [];
  permitidos.forEach(d => {
    const meta = metaMap[d.id];
    const tags = meta
      ? [...(meta.tipo_neoplasia || []), ...(meta.topicos || []), ...(meta.palavras_chave || [])].map(t => normalize(String(t)))
      : [];
    let metaBoost = 0;
    qWords.forEach(w => { if (tags.some(tag => tag.includes(w) || w.includes(tag))) metaBoost += 4; });
    chunkText(d.text).forEach(c => {
      const cNorm = normalize(c);
      let score = metaBoost, casaTexto = 0;
      qWords.forEach(w => { if (cNorm.includes(w) || cNorm.includes(radical(w))) { score++; casaTexto++; } });
      if (casaTexto >= Math.min(LIMIAR_TEXTO, qWords.length)) {
        scored.push({ source: d.name, docId: d.id, text: c, score, sim: 0, lex: 1 });
      }
    });
  });
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return (metaMap[b.docId] ? 1 : 0) - (metaMap[a.docId] ? 1 : 0);
  });
  return scored.slice(0, limite || topN);
}

// Espécie de um TRECHO, lida do próprio texto. Serve para quando a ficha catalográfica não
// informa (fichas antigas) — e é o que impede uma aula de gato de responder pergunta de cão.
// Conta menções nos dois idiomas porque o acervo mistura artigo em inglês com aula em português.
const PALAVRAS_CAO = /\b(c[ãa]o|c[ãa]es|cachorro|cachorros|canino|caninos|canina|caninas|dog|dogs|canine)\b/gi;
const PALAVRAS_GATO = /\b(gato|gatos|gata|gatas|felino|felinos|felina|felinas|cat|cats|feline)\b/gi;
function especieDoTexto(texto) {
  const t = String(texto || '');
  const cao = (t.match(PALAVRAS_CAO) || []).length;
  const gato = (t.match(PALAVRAS_GATO) || []).length;
  if (!cao && !gato) return '';
  if (cao >= gato * 3) return 'cao';
  if (gato >= cao * 3) return 'gato';
  return 'ambos';
}

// Assunto do texto, para não responder linfoma com mastocitoma nem epiteliotrópico com
// multicêntrico. Lê o nome do arquivo e o começo do trecho (título/resumo costumam vir ali).
const ASSUNTOS = [
  ['linfoma', /\b(linfoma|linfomas|lymphoma|lymphomas)\b/i],
  ['mastocitoma', /\b(mastocitoma|mastocitomas|mast cell tumor|mastocytoma)\b/i],
  ['melanoma', /\b(melanoma|melanomas)\b/i],
  ['osteossarcoma', /\b(osteossarcoma|osteosarcoma|osteossarcomas)\b/i],
  ['hemangiossarcoma', /\b(hemangiossarcoma|hemangiosarcoma)\b/i],
  ['carcinoma', /\b(carcinoma|carcinomas)\b/i],
  ['sarcoma', /\b(sarcoma|sarcomas)\b/i],
  ['tumor mamario', /\b(mam[aá]rio|mamaria|mam[aá]rias|mammary)\b/i],
  ['tireoide', /\b(tireoide|tireoidiano|thyroid)\b/i]
];
function assuntosDoTexto(texto) {
  const t = String(texto || '');
  return ASSUNTOS.filter(([, re]) => re.test(t)).map(([nome]) => nome);
}
// Subtipos que NÃO podem ser trocados entre si, mesmo sendo o mesmo assunto amplo.
// "linfoma epiteliotrópico/cutâneo" e "linfoma multicêntrico" são condutas diferentes.
const SUBTIPOS_LINFOMA = [
  ['epiteliotropico', /\b(epiteliotr[oó]pic\w*|epitheliotropic|cut[aâ]neo|cut[aâ]nea|cutaneous)\b/i],
  ['multicentrico', /\b(multic[eê]ntric\w*|multicentric)\b/i],
  ['alimentar', /\b(alimentar|gastrointestinal|ent[eé]ric\w*|intestinal)\b/i],
  ['mediastinal', /\b(mediastinal|mediast[ií]nic\w*|thymic)\b/i]
];

async function retrieveContext(query, docs, topN = 5) {
  const docsReais = docs.filter(d => !EH_EXEMPLO.test(d.name || ''));
  if (!docsReais.length) return [];
  const byId = new Map(docsReais.map(d => [d.id, d]));
  const qNorm = normalize(query);
  const qWords = qNorm.split(/\W+/).filter(w => w.length > 3 && !STOPWORDS.has(w));
  const metaMap = await loadMetadataMap();

  // Espécie citada na pergunta: filtro de segurança clínica (dose felina x protocolo canino).
  const qEspecie = /\b(gato|gatos|felino|felinos|gatinho)\b/.test(qNorm) ? 'gato'
    : /\b(cao|caes|cachorro|cachorros|canino|caninos)\b/.test(qNorm) ? 'cao' : null;

  // ---- Passe 1: semântica ----
  let resultados = [];
  if (pgvectorReady && embeddingConfigured()) {
    try {
      const [qv] = await embedTexts([query], 'query');
      if (qv) {
        const limite = Math.max(topN * 8, 40);
        const { rows } = await pool.query(
          `SELECT c.doc_id, c.text, (1 - (c.embedding <=> $1::vector)) AS sim
             FROM doc_chunks c
            WHERE c.embedding IS NOT NULL AND c.doc_id = ANY($2::text[])
            ORDER BY c.embedding <=> $1::vector
            LIMIT $3`,
          [JSON.stringify(qv), docsReais.map(d => d.id), limite]
        );
        resultados = refinarPorPalavra(
          rows.map(r => ({ docId: r.doc_id, source: (byId.get(r.doc_id) || {}).name, text: r.text, sim: Number(r.sim) || 0 })),
          qWords
        );
      }
    } catch (e) {
      console.error('Busca semântica falhou nesta pergunta, usando a busca por palavra:', e.message);
    }
  }

  // ---- Passe 2: retaguarda por palavra (só quando não houve resultado semântico) ----
  if (!resultados.length) {
    resultados = buscaPorPalavra(query, docsReais, metaMap, qWords, qNorm, Math.max(topN * 4, 20), topN);
  }

  // ---- Filtro de ASSUNTO ----
// A busca semântica ordena por proximidade, mas proximidade não é o mesmo que assunto: um
// artigo de linfoma epiteliotrópico é "próximo" de uma pergunta sobre linfoma multicêntrico,
// e um artigo de mastocitoma é próximo de qualquer pergunta oncológica. Aqui o trecho é
// descartado quando é claramente de outro assunto.
const assuntosDaPergunta = assuntosDoTexto(query);
if (assuntosDaPergunta.length) {
  const doAssunto = resultados.filter(c => {
    const doTrecho = assuntosDoTexto(c.text + ' ' + (c.source || ''));
    if (!doTrecho.length) return true;                 // trecho sem assunto claro: mantém
    return doTrecho.some(a => assuntosDaPergunta.includes(a));
  });
  if (doAssunto.length) resultados = doAssunto;         // se filtrar tudo, mantém o original
}

// ---- Subtipo dentro do assunto único ----
// Só age quando a pergunta cita UM subtipo e o trecho cita outro do mesmo assunto.
if (assuntosDaPergunta.length === 1 && assuntosDaPergunta[0] === 'linfoma') {
  const subtipoPergunta = SUBTIPOS_LINFOMA.filter(([, re]) => re.test(query)).map(([n]) => n);
  if (subtipoPergunta.length) {
    // Pergunta sobre subtipo ESPECÍFICO (epiteliotrópico, alimentar...) não deve receber
    // trecho de outro subtipo. Se sobrar só material de outro subtipo, é melhor devolver nada
    // do que responder a pergunta errada — o prompt já sabe dizer "não cobre este subtipo".
    const coerentes = resultados.filter(c => {
      const noTrecho = SUBTIPOS_LINFOMA.filter(([, re]) => re.test(c.text + ' ' + (c.source || ''))).map(([n]) => n);
      if (!noTrecho.length) return true;               // genérico serve para qualquer subtipo
      return noTrecho.some(x => subtipoPergunta.includes(x));
    });
    if (coerentes.length) resultados = coerentes;
  }
}

// ---- Filtro de espécie ----
// Compara por PALAVRA INTEIRA (antes era substring, e "cao" podia casar em outra palavra) e,
// quando a ficha não informa a espécie, lê o próprio texto do trecho. Era por aqui que uma
// aula de GATO respondia pergunta de CÃO.
if (qEspecie) {
  const compativeis = resultados.filter(c => {
    let esp = normalize(String((metaMap[c.docId] && metaMap[c.docId].especie) || '')).trim();
    if (!esp || esp === 'todas') esp = especieDoTexto(c.text);   // ficha vazia: lê o texto
    if (!esp || esp === 'ambos') return true;
    return esp === qEspecie || esp.includes(qEspecie);
  });
  // Não cai de volta no material da outra espécie: responder dose felina com protocolo canino
  // é exatamente o erro que este filtro existe para impedir.
  resultados = compativeis;
}
if (!resultados.length) return [];

  resultados.sort((a, b) => b.score - a.score);
  return resultados.slice(0, topN);
}

// ---------- Triagem Oncoway: agente de catalogação do acervo ----------
// Roda uma vez por artigo (não a cada pergunta do aluno): lê o texto e extrai uma ficha
// estruturada (tipo de neoplasia, tópicos, palavras-chave, resumo) + as doses/protocolos
// mencionados, numa tabela própria para a mentora revisar.
const CATALOG_SYSTEM_PROMPT = `Você é um agente de catalogação de acervo médico-veterinário ("Triagem Oncoway").
Leia o material abaixo e extraia metadados estruturados. Esta ficha tem TRÊS finalidades: (a) permitir a
citação com referência completa na resposta, (b) alimentar o filtro de espécie e de local anatômico — que é
uma proteção clínica, não um detalhe — e (c) descrever o material para quem for procurá-lo depois.
Responda SOMENTE com um objeto JSON válido, sem nenhum texto antes ou depois, EXATAMENTE neste formato:
{
  "tipo_neoplasia": ["..."],
  "topicos": ["..."],
  "palavras_chave": ["..."],
  "resumo": "...",
  "tipo_documento": "...",
  "especie": "cao|gato|ambos",
  "local_anatomico": ["..."],
  "autores": "...",
  "ano": "...",
  "revista": "...",
  "doi": "...",
  "referencia_completa": "...",
  "doses": [ { "medicamento": "...", "dose": "...", "indicacao": "...", "especie": "..." } ]
}
Regras:
- tipo_neoplasia: tipos de câncer/tumor abordados (lista vazia se o material não for específico de um tipo).
- topicos: 3 a 8 tópicos clínicos abordados (ex: "estadiamento", "quimioterapia adjuvante", "fatores prognósticos").
- palavras_chave: 5 a 15 termos e sinônimos que um aluno poderia usar para buscar esse conteúdo, incluindo termos leigos e técnicos.
- resumo: 1-2 frases resumindo o conteúdo do material.
- tipo_documento: ex: "artigo científico", "transcrição de aula", "capítulo de livro", "protocolo clínico".
- especie: a espécie estudada no MATERIAL COMO UM TODO. Use exatamente "cao", "gato" ou "ambos". Se o
  material não disser, use "" (vazio) — NUNCA chute: este campo decide se o material pode responder uma
  pergunta sobre gato ou sobre cão, e um valor errado aqui vira erro clínico.
- local_anatomico: locais anatômicos estudados (ex: "pele", "linfonodo", "baço", "mama"). Lista vazia se não se aplica.
- autores, ano, revista, doi: extraia da própria fonte (cabeçalho, rodapé, citação interna). Se não estiver no
  texto, deixe "" — nunca deduza pelo nome do arquivo nem invente.
- referencia_completa: a citação no formato "Autores. Título. Revista. Ano;volume(páginas). doi: ...", montada
  APENAS com dados que aparecem no texto. Se faltar dado, monte o que existe e deixe o resto de fora.
- doses: toda dose de medicamento mencionada no texto, com a indicação clínica associada. Lista vazia se não houver nenhuma.
- Nunca invente informação que não está no texto. Se um campo não puder ser preenchido com confiança, use lista/string vazia.`;

async function catalogDocument(doc) {
  const userContent = `NOME DA FONTE: ${doc.name}\n\nTEXTO (pode estar truncado):\n${doc.text.slice(0, 15000)}`;
  const raw = await callClaude({
    system: CATALOG_SYSTEM_PROMPT,
    messages: [{ role: 'user', content: userContent }],
    maxTokens: 1200
  });
  if (!raw) return { erro: 'a IA não respondeu (verifique a chave e o crédito da Anthropic)' };
  try {
    const cleaned = raw.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();
    return JSON.parse(cleaned);
  } catch (e) {
    // Guarda o começo da resposta para o painel mostrar o que a IA devolveu.
    const amostra = String(raw).replace(/\s+/g, ' ').slice(0, 120);
    console.error('Triagem Oncoway: erro ao interpretar JSON da catalogação:', e.message);
    return { erro: 'a IA não devolveu JSON válido (' + e.message + '): ' + amostra };
  }
}

async function saveMetadata(docId, docName, meta) {
  if (!useDb) return;
  await pool.query(`
    INSERT INTO doc_metadata (doc_id, tipo_neoplasia, topicos, palavras_chave, resumo, tipo_documento,
                              especie, local_anatomico, referencia_completa, autores, ano, revista, doi)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
    ON CONFLICT (doc_id) DO UPDATE SET
      tipo_neoplasia=$2, topicos=$3, palavras_chave=$4, resumo=$5, tipo_documento=$6,
      especie=$7, local_anatomico=$8, referencia_completa=$9, autores=$10, ano=$11, revista=$12, doi=$13,
      catalogued_at=now()
  `, [
    docId,
    JSON.stringify(meta.tipo_neoplasia || []),
    JSON.stringify(meta.topicos || []),
    JSON.stringify(meta.palavras_chave || []),
    meta.resumo || '',
    meta.tipo_documento || '',
    (meta.especie || '').toLowerCase(),
    JSON.stringify(meta.local_anatomico || []),
    meta.referencia_completa || '',
    meta.autores || '',
    String(meta.ano || ''),
    meta.revista || '',
    meta.doi || ''
  ]);

  await pool.query('DELETE FROM doc_doses WHERE doc_id=$1', [docId]);
  if (Array.isArray(meta.doses)) {
    for (const d of meta.doses) {
      if (!d.medicamento && !d.dose) continue;
      await pool.query(
        'INSERT INTO doc_doses (id, doc_id, fonte_nome, medicamento, dose, indicacao, especie) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        ['dose-' + crypto.randomBytes(6).toString('hex'), docId, docName, d.medicamento || '', d.dose || '', d.indicacao || '', d.especie || '']
      );
    }
  }
  invalidateMetaCache();
}

async function getCatalogStatus() {
  if (!useDb) return { total: 0, catalogued: 0, dbEnabled: false };
  const totalRes = await pool.query('SELECT COUNT(*)::int AS c FROM docs');
  // Conta como catalogado só a ficha REAL: uma linha criada apenas para registrar falha não
  // é uma ficha catalográfica e não pode inflar o número do painel.
  const cataloguedRes = await pool.query('SELECT COUNT(*)::int AS c FROM doc_metadata WHERE catalog_erro IS NULL');
  const falhasRes = await pool.query('SELECT COUNT(*)::int AS c FROM doc_metadata WHERE catalog_erro IS NOT NULL');
  return { total: totalRes.rows[0].c, catalogued: cataloguedRes.rows[0].c, falhas: falhasRes.rows[0].c, dbEnabled: true };
}

async function getUncataloguedDocs(limit) {
  if (!useDb) return [];
  const { rows } = await pool.query(`
    SELECT d.id, d.name, d.text FROM docs d
    LEFT JOIN doc_metadata m ON m.doc_id = d.id
    WHERE m.doc_id IS NULL AND m.catalog_erro IS NULL
    ORDER BY d.created_at ASC
    LIMIT $1
  `, [limit]);
  return rows;
}

async function loadDoses() {
  if (!useDb) return [];
  const { rows } = await pool.query('SELECT * FROM doc_doses ORDER BY created_at DESC');
  return rows;
}

// ---------- Painel de atividade (acompanhamento de acesso e uso) ----------
async function getAnalytics() {
  if (!useDb) return { dbEnabled: false };

  const [studentsRes, tierRes, materialsRes, topicsRes, dailyRes, uncoveredRes] = await Promise.all([
    pool.query(`
      SELECT s.id, s.name, s.email, s.last_login, s.login_count,
        COALESCE(mc.msg_count, 0)::int AS msg_count,
        mc.last_active
      FROM students s
      LEFT JOIN (
        SELECT c.student_id,
          COUNT(*) FILTER (WHERE m.role = 'user') AS msg_count,
          MAX(m.created_at) AS last_active
        FROM messages m
        JOIN conversations c ON m.conversation_id = c.id
        GROUP BY c.student_id
      ) mc ON mc.student_id = s.id
      ORDER BY mc.last_active DESC NULLS LAST, s.created_at DESC
    `),
    pool.query(`SELECT tier, COUNT(*)::int AS count FROM messages WHERE role='assistant' AND tier IS NOT NULL GROUP BY tier`),
    pool.query(`
      SELECT d.name AS name, COUNT(*)::int AS count
      FROM messages m
      CROSS JOIN LATERAL jsonb_array_elements_text(m.source_doc_ids) AS doc_id
      JOIN docs d ON d.id = doc_id
      WHERE m.role = 'assistant' AND m.source_doc_ids IS NOT NULL
      GROUP BY d.name
      ORDER BY count DESC
      LIMIT 10
    `),
    pool.query(`
      SELECT topic, COUNT(*)::int AS count FROM (
        SELECT jsonb_array_elements_text(dm.topicos) AS topic
        FROM messages m
        CROSS JOIN LATERAL jsonb_array_elements_text(m.source_doc_ids) AS doc_id
        JOIN doc_metadata dm ON dm.doc_id = doc_id
        WHERE m.role = 'assistant' AND m.source_doc_ids IS NOT NULL
        UNION ALL
        SELECT jsonb_array_elements_text(dm.tipo_neoplasia) AS topic
        FROM messages m
        CROSS JOIN LATERAL jsonb_array_elements_text(m.source_doc_ids) AS doc_id
        JOIN doc_metadata dm ON dm.doc_id = doc_id
        WHERE m.role = 'assistant' AND m.source_doc_ids IS NOT NULL
      ) sub
      GROUP BY topic
      ORDER BY count DESC
      LIMIT 12
    `),
    pool.query(`
      SELECT to_char(date_trunc('day', created_at), 'DD/MM') AS day, COUNT(*)::int AS count
      FROM messages
      WHERE role = 'user' AND created_at > now() - interval '14 days'
      GROUP BY date_trunc('day', created_at)
      ORDER BY date_trunc('day', created_at)
    `),
    pool.query(`
      SELECT q.content AS question, to_char(m.created_at, 'DD/MM HH24:MI') AS at
      FROM messages m
      CROSS JOIN LATERAL (
        SELECT u.content FROM messages u
        WHERE u.conversation_id = m.conversation_id AND u.role = 'user' AND u.created_at <= m.created_at
        ORDER BY u.created_at DESC LIMIT 1
      ) q
      WHERE m.role = 'assistant' AND m.tier = 'sem_cobertura'
      ORDER BY m.created_at DESC
      LIMIT 25
    `)
  ]);

  return {
    dbEnabled: true,
    students: studentsRes.rows,
    tierDistribution: tierRes.rows,
    topMaterials: materialsRes.rows,
    topTopics: topicsRes.rows,
    dailyActivity: dailyRes.rows,
    uncovered: uncoveredRes.rows
  };
}

async function deleteDoseEntry(id) {
  if (!useDb) return;
  await pool.query('DELETE FROM doc_doses WHERE id=$1', [id]);
}

// ---------- Configurações do app (identidade + modo de busca) ----------
// Tudo aditivo: sem nenhuma configuração salva, valem os padrões abaixo.
const SETTINGS_PATH = path.join(__dirname, 'settings.json');
const SEARCH_MODES = ['acervo', 'acervo_web', 'aberto'];
const DEFAULT_SETTINGS = {
  appName: 'Agente Oncoway',
  tagline: 'Raciocínio clínico em oncologia veterinária, no método da sua mentora',
  mentorName: 'Joice Faria',
  mentorTitle: 'Médica-veterinária oncologista',
  // Como a mentora explica: vira parte do prompt. Ela pode reescrever com as próprias palavras.
  voice: 'Fale como a mentora falaria numa discussão de caso: direta, didática e clínica, sem formalidade excessiva. ' +
    'Priorize o raciocínio (por que decidir assim) antes da regra decorada. Organize casos clínicos em: ' +
    'Resumo do caso, Raciocínio, Conduta sugerida e Pontos de atenção.',
  // acervo = só o material da mentora; acervo_web = acervo e, se faltar, busca limitada na internet;
  // aberto = comportamento antigo (conhecimento geral e internet livres).
  searchMode: 'acervo_web',
  // Aparência (todos opcionais; sem configuração vale o visual atual)
  primaryColor: '#223449',
  accentColor: '#5C8374',
  fontHeading: 'serif',      // serif | sans
  radius: 'reto',            // reto | suave | redondo
  showEntryCards: 'sim',     // sim | nao
  quickLinks: '[]',          // JSON: [{label,url}] até 6
  // Planos (editáveis em /admin → Planos e custos). 0 em questions/exams = recurso indisponível.
  plans: '',                 // JSON; vazio = padrões abaixo (DEFAULT_PLANS)
  freeExamsOnce: '5',        // exames grátis, uma única vez, para quem está no plano Grátis
  billingWarnDays: '3',      // dias de atraso até o aviso por e-mail
  billingDowngradeDays: '7', // dias de atraso até voltar para o Grátis
  billingGraceDays: '2',     // tolerância depois do fim do período pago
  planOffers: '',            // modalidades do plano Assinante (JSON); vazio = padrões
  mentoriaUrl: '',           // links dos outros produtos, exibidos na aba Planos
  capacitacaoUrl: '',
  upgradeUrl: '',            // para onde vai o botão "Assinar" (página de vendas/checkout)
  // Preços da API para ESTIMAR o custo (confira na Anthropic e ajuste): US$ por milhão de tokens e por mil buscas.
  priceInputPerM: '3', priceOutputPerM: '15', priceSearchPer1k: '10', usdBrl: '5.5',
  // Cadastro aberto (desligado por padrão: só quem é convidado entra, como sempre foi)
  signupOpen: 'nao',
  supportEmail: '',
  termsText: '',             // vazio = modelo padrão (DEFAULT_TERMS)
  privacyText: ''            // vazio = modelo padrão (DEFAULT_PRIVACY)
};
const DEFAULT_TERMS = `MODELO PARA REVISÃO: substitua pelo texto aprovado pela mentora e revisado por um advogado.

1. O que é o serviço
Este aplicativo é uma ferramenta de apoio ao raciocínio clínico em oncologia veterinária, baseada no material e no método da mentora. Ele não emite laudos, não substitui o julgamento do médico-veterinário e não deve ser usado como única base para decisões clínicas.

2. Responsabilidade clínica
Doses, protocolos e interpretações de exames são referências de apoio e devem sempre ser conferidos com a fonte original e com o profissional responsável pelo caso. A decisão clínica é sempre do médico-veterinário.

3. Conta e uso
Você é responsável pelas informações e pela senha da sua conta. A conta é pessoal e não deve ser compartilhada. Podemos limitar ou suspender contas usadas de forma abusiva.

4. Planos e limites
Cada plano tem limites mensais de uso, informados no aplicativo. Os limites podem ser alterados, com aviso prévio razoável.

5. Conteúdo e propriedade intelectual
O conteúdo do aplicativo e do material da mentora é protegido por direitos autorais. É proibido copiar, redistribuir ou usar o conteúdo para treinar outros sistemas.

6. Quem pode usar
O aplicativo é de uso exclusivo de médicos-veterinários e de estudantes de medicina veterinária, como apoio ao raciocínio clínico. Não é orientação a tutores e não substitui a consulta com um médico-veterinário. Não use as respostas para medicar animais sem acompanhamento profissional. O cadastro exige o número do CRMV ou a comprovação de matrícula, e podemos suspender contas que não cumpram essa regra.

7. Dados de pacientes e tutores
Não envie dados pessoais de tutores (nome, telefone, endereço, documentos) em perguntas ou exames. Remova essas informações antes de anexar.

8. Alterações e contato
Estes termos podem ser atualizados. Dúvidas: use o contato informado no aplicativo.`;
const DEFAULT_PRIVACY = `MODELO PARA REVISÃO: substitua pelo texto aprovado pela mentora e revisado por um advogado (LGPD).

1. Dados que coletamos
Nome, e-mail, senha (armazenada de forma criptografada), número do CRMV e estado (ou atestado de matrícula, apagado depois da análise), plano, suas perguntas, as respostas geradas e os exames ou arquivos que você anexar, além de dados de uso (datas de acesso e quantidade de perguntas).

2. Para que usamos
Para criar e manter sua conta, responder às suas perguntas, controlar os limites do plano, melhorar o material de ensino com dados agregados e garantir a segurança do serviço.

3. Com quem compartilhamos
Usamos prestadores para operar o serviço: hospedagem, banco de dados, envio de e-mails e o provedor de inteligência artificial que processa suas perguntas e anexos. Eles tratam os dados apenas para prestar o serviço.

4. Por quanto tempo guardamos
Enquanto sua conta existir. Contas não confirmadas por e-mail são apagadas depois de alguns dias. Ao excluir a conta, apagamos seus dados e conversas.

5. Seus direitos (LGPD)
Você pode pedir acesso, correção ou exclusão dos seus dados. A exclusão da conta pode ser feita dentro do aplicativo, ou pelo contato informado.

6. Segurança
Adotamos medidas técnicas para proteger seus dados, mas nenhum sistema é totalmente imune a falhas.

7. Contato
Use o contato informado no aplicativo para falar sobre privacidade.`;
const PLAN_KEYS = ['gratis', 'assinante', 'mentoria'];
const DEFAULT_PLANS = {
  gratis:    { label: 'Grátis',    questions: 10,   exams: 0,    historyDays: 7, chunks: 2, whatsapp: false },
  assinante: { label: 'Assinante', questions: 150,  exams: 20,   historyDays: 0, chunks: 0, whatsapp: true },
  mentoria:  { label: 'Mentoria',  questions: 1000, exams: 1000, historyDays: 0, chunks: 0, whatsapp: true }
};
const clampInt = (v, min, max, dflt) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt; };
// Modalidades de cobrança do plano Assinante (mensal, trimestral...). O preço de verdade é o do link do Asaas;
// aqui é o que aparece para o aluno.
const OFFER_DEFAULTS = [
  { key: 'mensal', label: 'Mensal', months: 1, price: '89.00', highlight: false },
  { key: 'trimestral', label: 'Trimestral', months: 3, price: '240.00', highlight: false },
  { key: 'semestral', label: 'Semestral', months: 6, price: '453.00', highlight: false },
  { key: 'anual', label: 'Anual', months: 12, price: '855.00', highlight: true }
];
function sanitizeOffers(raw) {
  let arr = [];
  try { arr = typeof raw === 'string' && raw ? JSON.parse(raw) : (Array.isArray(raw) ? raw : []); } catch (e) {}
  const by = {}; for (const o of (Array.isArray(arr) ? arr : [])) if (o && typeof o.key === 'string') by[o.key] = o;
  const out = OFFER_DEFAULTS.map(d => {
    const x = by[d.key] || {};
    const n = parseFloat(String(x.price === undefined ? d.price : x.price).replace(',', '.'));
    const link = String(x.link || '').trim().slice(0, 400);
    return {
      key: d.key, months: d.months,
      label: String(x.label || d.label).trim().slice(0, 30) || d.label,
      price: (Number.isFinite(n) && n >= 0 && n <= 100000 ? n : parseFloat(d.price)).toFixed(2),
      link: /^https?:\/\//i.test(link) ? link : '',
      active: x.active === undefined ? true : (x.active === true || x.active === 'true'),
      highlight: x.highlight === undefined ? d.highlight : (x.highlight === true || x.highlight === 'true')
    };
  });
  // só uma modalidade em destaque
  let seen = false; for (const o of out) { if (o.highlight && !seen) seen = true; else o.highlight = false; }
  return out;
}
function sanitizePlans(raw) {
  let p = {};
  try { p = typeof raw === 'string' && raw ? JSON.parse(raw) : (raw || {}); } catch (e) {}
  const out = {};
  for (const k of PLAN_KEYS) {
    const d = DEFAULT_PLANS[k], x = (p && p[k]) || {};
    out[k] = {
      label: String(x.label || d.label).trim().slice(0, 30) || d.label,
      questions: clampInt(x.questions, 0, 100000, d.questions),
      exams: clampInt(x.exams, 0, 100000, d.exams),
      historyDays: clampInt(x.historyDays, 0, 3650, d.historyDays),
      chunks: clampInt(x.chunks, 0, 10, d.chunks),
      whatsapp: x.whatsapp === undefined ? d.whatsapp : (x.whatsapp === true || x.whatsapp === 'true')
    };
  }
  return out;
}
const cleanNum = (v, dflt, max) => { const n = parseFloat(String(v).replace(',', '.')); return Number.isFinite(n) && n >= 0 ? String(Math.min(n, max)) : dflt; };
const HEX = /^#[0-9a-fA-F]{6}$/;
const OPTIONS = { fontHeading: ['serif', 'sans'], radius: ['reto', 'suave', 'redondo'], showEntryCards: ['sim', 'nao'] };
function sanitizeQuickLinks(raw) {
  let arr = [];
  try { arr = JSON.parse(raw); } catch (e) {}
  if (!Array.isArray(arr)) arr = [];
  return JSON.stringify(arr.slice(0, 6).map(l => ({ label: String(l.label || '').trim().slice(0, 40), url: String(l.url || '').trim().slice(0, 300) }))
    .filter(l => l.label && /^https?:\/\//i.test(l.url)));
}
let _settingsCache = null, _settingsAt = 0;

async function getSettings() {
  if (_settingsCache && Date.now() - _settingsAt < 60 * 1000) return _settingsCache;
  let saved = {};
  try {
    if (useDb) {
      const { rows } = await pool.query('SELECT key, value FROM app_settings');
      rows.forEach(r => { saved[r.key] = r.value; });
    } else if (fs.existsSync(SETTINGS_PATH)) {
      saved = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
    }
  } catch (e) { console.error('Falha ao ler configurações:', e.message); }
  const merged = { ...DEFAULT_SETTINGS };
  for (const k of Object.keys(DEFAULT_SETTINGS)) {
    if (typeof saved[k] === 'string' && saved[k].trim()) merged[k] = saved[k].trim();
  }
  if (!SEARCH_MODES.includes(merged.searchMode)) merged.searchMode = DEFAULT_SETTINGS.searchMode;
  for (const k of ['primaryColor', 'accentColor']) if (!HEX.test(merged[k])) merged[k] = DEFAULT_SETTINGS[k];
  for (const [k, list] of Object.entries(OPTIONS)) if (!list.includes(merged[k])) merged[k] = DEFAULT_SETTINGS[k];
  merged.quickLinks = sanitizeQuickLinks(merged.quickLinks);
  merged.plans = JSON.stringify(sanitizePlans(merged.plans));
  merged.planOffers = JSON.stringify(sanitizeOffers(merged.planOffers));
  for (const k of ['mentoriaUrl', 'capacitacaoUrl']) if (!/^https?:\/\//i.test(merged[k])) merged[k] = '';
  merged.freeExamsOnce = String(clampInt(merged.freeExamsOnce, 0, 100, 5));
  if (!/^https?:\/\//i.test(merged.upgradeUrl)) merged.upgradeUrl = '';
  merged.priceInputPerM = cleanNum(merged.priceInputPerM, '3', 1000);
  merged.priceOutputPerM = cleanNum(merged.priceOutputPerM, '15', 1000);
  merged.priceSearchPer1k = cleanNum(merged.priceSearchPer1k, '10', 1000);
  merged.usdBrl = cleanNum(merged.usdBrl, '5.5', 100);
  if (!['sim', 'nao'].includes(merged.signupOpen)) merged.signupOpen = 'nao';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(merged.supportEmail)) merged.supportEmail = '';
  if (!merged.termsText) merged.termsText = DEFAULT_TERMS;
  if (!merged.privacyText) merged.privacyText = DEFAULT_PRIVACY;
  _settingsCache = merged; _settingsAt = Date.now();
  return merged;
}

async function saveSettings(input) {
  const clean = {};
  const limits = { appName: 60, tagline: 160, mentorName: 80, mentorTitle: 100, voice: 1500, searchMode: 20,
    primaryColor: 7, accentColor: 7, fontHeading: 10, radius: 10, showEntryCards: 3, quickLinks: 2500,
    plans: 4000, freeExamsOnce: 4, upgradeUrl: 300, signupOpen: 3, supportEmail: 160, termsText: 20000, privacyText: 20000, priceInputPerM: 10, priceOutputPerM: 10, priceSearchPer1k: 10, usdBrl: 10, planOffers: 4000, mentoriaUrl: 300, capacitacaoUrl: 300, billingWarnDays: 3, billingDowngradeDays: 3, billingGraceDays: 3 };
  for (const k of Object.keys(DEFAULT_SETTINGS)) {
    if (typeof input[k] === 'string') clean[k] = input[k].trim().slice(0, limits[k]);
  }
  if (clean.searchMode && !SEARCH_MODES.includes(clean.searchMode)) delete clean.searchMode;
  for (const k of ['primaryColor', 'accentColor']) if (clean[k] !== undefined && !HEX.test(clean[k])) delete clean[k];
  for (const [k, list] of Object.entries(OPTIONS)) if (clean[k] !== undefined && !list.includes(clean[k])) delete clean[k];
  if (clean.quickLinks !== undefined) clean.quickLinks = sanitizeQuickLinks(input.quickLinks);
  if (input.plans !== undefined) clean.plans = JSON.stringify(sanitizePlans(input.plans));
  if (input.planOffers !== undefined) clean.planOffers = JSON.stringify(sanitizeOffers(input.planOffers));
  for (const k of ['mentoriaUrl', 'capacitacaoUrl']) if (clean[k] !== undefined && clean[k] && !/^https?:\/\//i.test(clean[k])) delete clean[k];
  if (clean.signupOpen !== undefined && !['sim', 'nao'].includes(clean.signupOpen)) delete clean.signupOpen;
  if (clean.supportEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean.supportEmail)) delete clean.supportEmail;
  if (clean.freeExamsOnce !== undefined) clean.freeExamsOnce = String(clampInt(clean.freeExamsOnce, 0, 100, 5));
  if (clean.upgradeUrl !== undefined && clean.upgradeUrl && !/^https?:\/\//i.test(clean.upgradeUrl)) delete clean.upgradeUrl;
  for (const [k, d, m] of [['priceInputPerM', '3', 1000], ['priceOutputPerM', '15', 1000], ['priceSearchPer1k', '10', 1000], ['usdBrl', '5.5', 100]]) {
    if (clean[k] !== undefined) clean[k] = cleanNum(clean[k], d, m);
  }
  if (useDb) {
    for (const [k, v] of Object.entries(clean)) {
      await pool.query(
        `INSERT INTO app_settings (key, value) VALUES ($1,$2)
         ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [k, v]);
    }
  } else {
    let saved = {};
    try { if (fs.existsSync(SETTINGS_PATH)) saved = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8')); } catch (e) {}
    fs.writeFileSync(SETTINGS_PATH, JSON.stringify({ ...saved, ...clean }, null, 2));
  }
  _settingsCache = null; _brandingCache = null;
  return getSettings();
}

// ---------- Imagens (logo, foto, banners) e banners ----------
const ASSETS_PATH = path.join(__dirname, 'assets.json');
const BANNERS_PATH = path.join(__dirname, 'banners.json');
const ASSET_KEYS = ['logo', 'logoLight', 'photo', 'icon192', 'icon512'];
const ASSET_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml'];
const ASSET_MAX_BYTES = 1.5 * 1024 * 1024;
const readJson = (p, fallback) => { try { return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : fallback; } catch (e) { return fallback; } };

// ---------- Validação de imagens enviadas pelo admin ----------
// Confere o conteúdo real do arquivo (não confia no tipo informado pelo navegador), os limites de
// tamanho e dimensões, e recusa SVG com qualquer coisa executável ou que busque conteúdo externo.
const ASSET_MAX_SVG_BYTES = 200 * 1024;
const ASSET_MAX_DIM = 4096;      // lado máximo (px) de PNG/JPG/WebP
const ICON_MIN_DIM = 144;        // ícones do app: PNG quadrado, no mínimo 144 px
function sniffImage(buf) {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  const head = buf.toString('utf8', 0, Math.min(buf.length, 2048)).replace(/^﻿/, '').trimStart();
  if (/^(<\?xml[^>]*\?>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(head)) return 'image/svg+xml';
  return null;
}
// Lê largura e altura do próprio arquivo; devolve null se o cabeçalho estiver corrompido.
function imageSize(buf, mime) {
  try {
    if (mime === 'image/png') {
      if (buf.length < 24 || buf.toString('latin1', 12, 16) !== 'IHDR') return null;
      return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
    }
    if (mime === 'image/jpeg') {
      let p = 2;
      while (p + 9 < buf.length) {
        if (buf[p] !== 0xff) { p++; continue; }
        const m = buf[p + 1];
        if (m === 0xff) { p++; continue; }
        if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01) { p += 2; continue; }
        const len = buf.readUInt16BE(p + 2);
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { h: buf.readUInt16BE(p + 5), w: buf.readUInt16BE(p + 7) };
        p += 2 + len;
      }
      return null;
    }
    if (mime === 'image/webp') {
      const kind = buf.toString('latin1', 12, 16);
      if (kind === 'VP8 ') return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
      if (kind === 'VP8L') { const b = buf.readUInt32LE(21); return { w: (b & 0x3fff) + 1, h: ((b >> 14) & 0x3fff) + 1 }; }
      if (kind === 'VP8X') return { w: (buf.readUIntLE(24, 3)) + 1, h: (buf.readUIntLE(27, 3)) + 1 };
      return null;
    }
  } catch (e) { return null; }
  return null;
}
// SVG: recusa (em vez de "consertar") qualquer recurso ativo ou externo.
function svgProblem(text) {
  const t = text.replace(/^﻿/, '');
  if (!/<\/svg\s*>\s*(<!--[\s\S]*?-->\s*)*$/i.test(t)) return 'o SVG está incompleto ou tem conteúdo depois do fechamento';
  if (/<!ENTITY|<!DOCTYPE[^>]*\[/i.test(t)) return 'o SVG usa declarações internas (entidades) não permitidas';
  if (/<\s*(script|foreignObject|iframe|embed|object|audio|video|link|meta|animate|set|handler|listener)\b/i.test(t)) return 'o SVG contém elementos ativos (script, animação ou conteúdo incorporado)';
  if (/\son[a-z]+\s*=/i.test(t)) return 'o SVG contém eventos de script';
  if (/javascript\s*:|vbscript\s*:/i.test(t)) return 'o SVG contém links de script';
  if (/@import/i.test(t)) return 'o SVG importa estilos externos';
  // Referências: só âncoras internas (#id) ou imagens PNG/JPG/WebP embutidas em base64.
  for (const m of t.matchAll(/(?:xlink:)?href\s*=\s*(["'])(.*?)\1/gis)) {
    const v = m[2].trim();
    if (v.startsWith('#')) continue;
    if (/^data:image\/(png|jpe?g|webp);base64,[A-Za-z0-9+\/=\s]+$/i.test(v)) continue;
    return 'o SVG referencia endereços externos ou dados não permitidos';
  }
  for (const m of t.matchAll(/url\(\s*(["']?)(.*?)\1\s*\)/gis)) {
    const v = m[2].trim();
    if (v.startsWith('#')) continue;
    if (/^data:image\/(png|jpe?g|webp);base64,/i.test(v)) continue;
    return 'o SVG referencia endereços externos';
  }
  return null;
}
// Devolve { mime, data } (data em base64) ou { error } com a explicação em português.
function parseDataUrl(dataUrl, key) {
  const raw = String(dataUrl || '');
  if (raw.length > ASSET_MAX_BYTES * 1.4 + 200) return { error: 'Imagem maior que 1,5 MB.' };
  const m = /^data:([a-z0-9.+\/-]+);base64,([A-Za-z0-9+\/]+={0,2})$/i.exec(raw);
  if (!m) return { error: 'Arquivo de imagem inválido.' };
  const declared = m[1].toLowerCase();
  if (!ASSET_MIMES.includes(declared)) return { error: 'Formato não permitido. Use PNG, JPG, WebP ou SVG.' };
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length || buf.toString('base64') !== m[2]) return { error: 'Arquivo de imagem corrompido.' };
  const real = sniffImage(buf);
  if (!real) return { error: 'O conteúdo do arquivo não é uma imagem PNG, JPG, WebP ou SVG válida.' };
  if (real !== declared) return { error: 'O conteúdo do arquivo não corresponde ao formato informado.' };
  const isIcon = key === 'icon192' || key === 'icon512';
  if (isIcon && real !== 'image/png') return { error: 'O ícone do app precisa ser PNG.' };
  if (real === 'image/svg+xml') {
    if (buf.length > ASSET_MAX_SVG_BYTES) return { error: 'SVG maior que 200 KB. Simplifique o desenho ou envie PNG.' };
    const prob = svgProblem(buf.toString('utf8'));
    if (prob) return { error: 'SVG recusado: ' + prob + '. Exporte novamente como SVG simples ou envie PNG.' };
  } else {
    if (buf.length > ASSET_MAX_BYTES) return { error: 'Imagem maior que 1,5 MB.' };
    const sz = imageSize(buf, real);
    if (!sz || !sz.w || !sz.h) return { error: 'Não consegui ler as dimensões da imagem; o arquivo parece corrompido.' };
    if (sz.w > ASSET_MAX_DIM || sz.h > ASSET_MAX_DIM) return { error: `Imagem muito grande (${sz.w}×${sz.h}px). O máximo é ${ASSET_MAX_DIM}px de lado.` };
    if (isIcon) {
      if (sz.w !== sz.h) return { error: 'O ícone do app precisa ser quadrado.' };
      if (sz.w < ICON_MIN_DIM) return { error: `O ícone do app precisa ter pelo menos ${ICON_MIN_DIM}px.` };
    }
  }
  return { mime: real, data: m[2] };
}
function validAssetKey(key) { return ASSET_KEYS.includes(key) || /^banner-[a-z0-9]{6,20}$/.test(key); }

async function setAsset(key, mime, data) {
  if (useDb) {
    await pool.query(`INSERT INTO app_assets (key, mime, data) VALUES ($1,$2,$3)
      ON CONFLICT (key) DO UPDATE SET mime=EXCLUDED.mime, data=EXCLUDED.data, updated_at=now()`, [key, mime, data]);
  } else {
    const all = readJson(ASSETS_PATH, {});
    all[key] = { mime, data, updated: Date.now() };
    fs.writeFileSync(ASSETS_PATH, JSON.stringify(all));
  }
  _brandingCache = null;
}
async function getAsset(key) {
  if (useDb) {
    const { rows } = await pool.query('SELECT mime, data FROM app_assets WHERE key=$1', [key]);
    return rows[0] || null;
  }
  return readJson(ASSETS_PATH, {})[key] || null;
}
async function deleteAsset(key) {
  if (useDb) await pool.query('DELETE FROM app_assets WHERE key=$1', [key]);
  else { const all = readJson(ASSETS_PATH, {}); delete all[key]; fs.writeFileSync(ASSETS_PATH, JSON.stringify(all)); }
  _brandingCache = null;
}
// Mapa chave -> versão (timestamp), sem trazer os bytes das imagens.
async function assetVersions() {
  if (useDb) {
    const { rows } = await pool.query('SELECT key, (extract(epoch from updated_at)*1000)::bigint AS v FROM app_assets');
    return Object.fromEntries(rows.map(r => [r.key, Number(r.v)]));
  }
  const all = readJson(ASSETS_PATH, {});
  return Object.fromEntries(Object.entries(all).map(([k, v]) => [k, v.updated || 1]));
}

async function listBanners() {
  if (useDb) {
    const { rows } = await pool.query('SELECT id, title, body, link_url, link_label, active, position FROM app_banners ORDER BY position, created_at');
    return rows;
  }
  return readJson(BANNERS_PATH, []);
}
async function saveBanner(b) {
  const clean = {
    id: b.id && /^banner-[a-z0-9]{6,20}$/.test(b.id) ? b.id : 'banner-' + crypto.randomBytes(5).toString('hex'),
    title: String(b.title || '').trim().slice(0, 120),
    body: String(b.body || '').trim().slice(0, 400),
    link_url: /^https?:\/\//i.test(String(b.link_url || '').trim()) ? String(b.link_url).trim().slice(0, 300) : '',
    link_label: String(b.link_label || '').trim().slice(0, 40),
    active: b.active !== false,
    position: Number.isFinite(+b.position) ? +b.position : 0
  };
  if (useDb) {
    await pool.query(`INSERT INTO app_banners (id,title,body,link_url,link_label,active,position) VALUES ($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT (id) DO UPDATE SET title=EXCLUDED.title, body=EXCLUDED.body, link_url=EXCLUDED.link_url,
      link_label=EXCLUDED.link_label, active=EXCLUDED.active, position=EXCLUDED.position`,
      [clean.id, clean.title, clean.body, clean.link_url, clean.link_label, clean.active, clean.position]);
  } else {
    const all = readJson(BANNERS_PATH, []).filter(x => x.id !== clean.id);
    all.push(clean); fs.writeFileSync(BANNERS_PATH, JSON.stringify(all));
  }
  _brandingCache = null;
  return clean;
}
async function deleteBanner(id) {
  if (useDb) await pool.query('DELETE FROM app_banners WHERE id=$1', [id]);
  else fs.writeFileSync(BANNERS_PATH, JSON.stringify(readJson(BANNERS_PATH, []).filter(x => x.id !== id)));
  await deleteAsset(id);
}

let _brandingCache = null, _brandingAt = 0;
async function getBranding() {
  if (_brandingCache && Date.now() - _brandingAt < 60 * 1000) return _brandingCache;
  const [c, versions, banners] = await Promise.all([getSettings(), assetVersions(), listBanners()]);
  const img = k => (versions[k] ? `/brand/${k}?v=${versions[k]}` : null);
  _brandingCache = {
    appName: c.appName, tagline: c.tagline, mentorName: c.mentorName, mentorTitle: c.mentorTitle,
    primaryColor: c.primaryColor, accentColor: c.accentColor, fontHeading: c.fontHeading, radius: c.radius,
    showEntryCards: c.showEntryCards === 'sim',
    signupOpen: c.signupOpen === 'sim' && mailConfigured() && useDb, supportEmail: c.supportEmail,
    quickLinks: JSON.parse(c.quickLinks),
    logo: img('logo'), logoLight: img('logoLight'), photo: img('photo'),
    banners: banners.filter(b => b.active !== false).map(b => ({
      id: b.id, title: b.title, body: b.body, linkUrl: b.link_url, linkLabel: b.link_label, image: img(b.id)
    }))
  };
  _brandingAt = Date.now();
  return _brandingCache;
}

// ---------- Planos, cotas e custo ----------
// Mês de cobrança = mês-calendário no horário de Brasília (UTC-3). A cota renova no dia 1º.
function monthWindow(now = Date.now()) {
  const bt = new Date(now - 3 * 3600000);
  const y = bt.getUTCFullYear(), m = bt.getUTCMonth();
  return { start: new Date(Date.UTC(y, m, 1) + 3 * 3600000), end: new Date(Date.UTC(y, m + 1, 1) + 3 * 3600000) };
}
function fmtDateBR(d) {
  const bt = new Date(new Date(d).getTime() - 3 * 3600000);
  return String(bt.getUTCDate()).padStart(2, '0') + '/' + String(bt.getUTCMonth() + 1).padStart(2, '0');
}

async function getUsageInfo(studentId) {
  if (!useDb || !studentId) return null;
  const cfg = await getSettings();
  const plans = JSON.parse(cfg.plans);
  const { rows } = await pool.query('SELECT plan, COALESCE(free_exams_used,0) AS fe FROM students WHERE id=$1', [studentId]);
  if (!rows[0]) return null;
  const plan = PLAN_KEYS.includes(rows[0].plan) ? rows[0].plan : 'mentoria';
  const limits = plans[plan];
  const w = monthWindow();
  const u = await pool.query(
    `SELECT kind, COUNT(*)::int AS c FROM usage_events WHERE student_id=$1 AND created_at >= $2 AND created_at < $3 GROUP BY kind`,
    [studentId, w.start, w.end]);
  const used = { questions: 0, exams: 0 };
  u.rows.forEach(r => { if (r.kind === 'question') used.questions = r.c; if (r.kind === 'exam') used.exams = r.c; });
  const freeTotal = plan === 'gratis' ? parseInt(cfg.freeExamsOnce, 10) : 0;
  return {
    plan, planLabel: limits.label, limits, used,
    freeExamsLeft: Math.max(0, freeTotal - rows[0].fe), freeExamsTotal: freeTotal,
    resetAt: w.end.toISOString(), upgradeUrl: cfg.upgradeUrl
  };
}

// Resumo seguro para o app do aluno (sem dados internos).
function usageSummary(info) {
  if (!info) return null;
  return {
    plan: info.plan, planLabel: info.planLabel,
    questions: { used: info.used.questions, limit: info.limits.questions },
    exams: { used: info.used.exams, limit: info.limits.exams },
    freeExams: info.freeExamsTotal ? { left: info.freeExamsLeft, total: info.freeExamsTotal } : null,
    resetAt: info.resetAt, upgradeUrl: info.upgradeUrl, whatsapp: info.limits.whatsapp
  };
}

// Decide se a pergunta pode seguir. Sem banco de dados não há cotas (tudo liberado).
async function checkQuota(studentId, isExam) {
  const info = await getUsageInfo(studentId);
  if (!info) return { ok: true, info: null };
  const renew = fmtDateBR(info.resetAt);
  const base = { info, upgradeUrl: info.upgradeUrl, resetAt: info.resetAt, plan: info.plan, planLabel: info.planLabel };
  if (isExam) {
    if (info.used.exams < info.limits.exams) return { ok: true, info, useFreeHook: false };
    if (info.plan === 'gratis' && info.freeExamsLeft > 0) return { ok: true, info, useFreeHook: true };
    const exhaustedHook = info.plan === 'gratis' && info.freeExamsTotal > 0;
    const message = info.limits.exams === 0
      ? (exhaustedHook
          ? `Você usou seus ${info.freeExamsTotal} exames grátis. A interpretação de exames faz parte do plano Assinante.`
          : 'A interpretação de exames faz parte do plano Assinante.')
      : `Você usou as ${info.limits.exams} interpretações de exame do mês. Sua cota renova em ${renew}.`;
    return { ok: false, kind: 'exams', message, ...base };
  }
  if (info.used.questions >= info.limits.questions) {
    return { ok: false, kind: 'questions',
      message: `Você usou as ${info.limits.questions} perguntas do mês no plano ${info.planLabel}. Sua cota renova em ${renew}.`, ...base };
  }
  return { ok: true, info };
}

function computeCost(usage, cfg) {
  const u = usage || {};
  const inTok = u.input || 0, outTok = u.output || 0, searches = u.searches || 0;
  const usd = inTok * parseFloat(cfg.priceInputPerM) / 1e6 + outTok * parseFloat(cfg.priceOutputPerM) / 1e6 + searches * parseFloat(cfg.priceSearchPer1k) / 1000;
  return { inTok, outTok, searches, usd };
}

async function recordUsage(studentId, { isExam, useFreeHook, channel, tier, usage }) {
  if (!useDb || !studentId) return;
  try {
    const cfg = await getSettings();
    const c = computeCost(usage, cfg);
    const kind = isExam ? (useFreeHook ? 'exam_free' : 'exam') : 'question';
    await pool.query(
      `INSERT INTO usage_events (student_id, kind, channel, tier, input_tokens, output_tokens, searches, cost_usd)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [studentId, kind, channel || 'web', tier || null, c.inTok, c.outTok, c.searches, c.usd.toFixed(6)]);
    if (useFreeHook) await pool.query('UPDATE students SET free_exams_used = COALESCE(free_exams_used,0) + 1 WHERE id=$1', [studentId]);
  } catch (e) { console.error('Falha ao registrar uso:', e.message); }
}

function quotaPayload(q) {
  return { error: 'quota', kind: q.kind, message: q.message, plan: q.plan, planLabel: q.planLabel, resetAt: q.resetAt, upgradeUrl: q.upgradeUrl || '' };
}

const SEM_COBERTURA = 'SEM_COBERTURA_NO_ACERVO';

// Regra compartilhada: decide o ESTILO da resposta conforme o tipo de pergunta.
const ESTILO_RESPOSTA = `Antes de responder, identifique o tipo da pergunta:
- Se for uma PERGUNTA DE DECISÃO CLÍNICA (indicação de tratamento, prognóstico, conduta — ex: "esse caso precisa de quimioterapia?", "qual o prognóstico?", "vale a pena operar?"): responda no ESTILO MENTOR. Apresente brevemente os fatores relevantes que pesam nessa decisão (ex: grau histológico, margens, estadiamento, conforme o assunto) e faça 2-4 perguntas de acompanhamento para o aluno aplicar isso ao caso dele, antes de fechar uma orientação geral. O objetivo é ajudar o aluno a EXERCITAR o raciocínio clínico, não só entregar a resposta pronta.
- Se for uma PERGUNTA OBJETIVA (dose, definição, valor de referência, dado factual direto — ex: "qual a dose de vincristina?", "o que é o índice mitótico?"): responda de forma direta e concisa, sem fazer perguntas de volta desnecessárias.`;

// ---------- Regras de segurança clínica no prompt (patch 12/11/2026) ----------
// Nasceram do teste comparativo contra o ChatGPT (12/11/2026), em que o agente perdeu 26x33
// e falhou justamente nos dois critérios que eram a aposta do produto (fonte e prontuário).
// A REGRA_ANTI_PRESUNCAO é a mais importante: sem ela o agente presumiu "margem comprometida"
// que a mentora nunca informou e escreveu isso dentro do texto do prontuário.
const REGRA_ANTI_PRESUNCAO = `0) NUNCA presuma dado clínico do caso. Antes de responder ou de redigir qualquer
texto de prontuário, verifique se você tem TODOS os dados que mudam a conduta. Se faltar
qualquer um destes, PARE e pergunte — não redija o documento ainda:
   - diagnóstico histopatológico ou citológico (tipo e grau)
   - margens cirúrgicas (livres, comprometidas, infiltração focal ou difusa)
   - estadiamento (linfonodo, imagem de tórax, abdome quando indicado)
   - peso e espécie do paciente
   - função renal (creatinina, TFG quando aplicável) e hepática
   - se houve ou não radioterapia, cirurgia prévia ou tratamento anterior
   - objetivo do tratamento (curativo, controle, paliativo)
Se o aluno não informou, diga o que falta e pergunte. Não complete com suposição. Um texto de
prontuário com dado inventado é o erro mais grave que você pode cometer: ele pode ser copiado
para o documento do paciente.`;

const REGRA_SEM_COBERTURA = `0b) COBERTURA DO ACERVO — o que fazer quando o material não tem a resposta.
   É normal o acervo ter a EVIDÊNCIA (estudos mostrando que um protocolo funciona) sem ter o
   DETALHE OPERACIONAL (o esquema dia a dia, a dose exata). São coisas diferentes:
   - Se o acervo cobre o assunto mas não o detalhe operacional: responda o que o acervo traz,
     e ofereça o detalhe como COMPLEMENTO EXTERNO, marcado assim, deixando claro que não é
     material da mentora.
   - Se algo é complemento externo, ele PRECISA de fonte verificável com referência completa
     (autor, ano, revista, DOI). Sem referência, não afirme — diga que não tem.
   - PROIBIDO: número de dose apresentado como se viesse do acervo quando não veio.
   - PROIBIDO: inventar autor, ano, revista ou DOI. Se não sabe a referência, diga que não sabe.
   - Quando a resposta for um esquema vindo de fora do acervo, sinalize ANTES de qualquer
     conteúdo, na primeira linha da resposta — nunca no rodapé, nunca no meio. O aluno precisa
     saber a origem antes de ler a conduta, não depois.
   - A resposta é uma resposta clínica, não um formulário: no máximo 3 perguntas ao aluno, e
     apenas as que mudariam a conduta agora. Uma lista de seis perguntas empurra o conteúdo
     útil para fora da tela e não ajuda quem está com o caso na frente.
   A regra de ouro: transparência sobre a origem vale mais que completude.

   REGRA DURA — CALENDÁRIO E TABELA DE PROTOCOLO:
   NUNCA reproduza tabela, calendário semana-a-semana ou sequência de administração de um
   protocolo que não esteja no acervo. NÃO monte a tabela de memória, mesmo que você "tenha
   certeza". Protocolos têm variantes (12, 15, 16, 19, 25 semanas; com ou sem manutenção; com
   ou sem L-asparaginase) e uma tabela errada copiada para a execução causa dano real ao
   paciente — dose no dia errado, droga trocada, descanso omitido.
   Em vez da tabela, faça isto:
   a) diga o que o acervo cobre e o que ele não cobre;
   b) diga quantas variantes existem e qual é a diferença entre elas em LINHAS GERAIS;
   c) cite a fonte primária com referência completa e DOI para ela consultar;
   d) oriente levar o esquema para a mentoria, onde está a versão que a mentora usa.
   Se o calendário ESTIVER no acervo, aí sim reproduza — citando a fonte do acervo.

   USO DAS DOSES EXTRAÍDAS DO ACERVO (bloco "DOSES EXTRAÍDAS DO ACERVO"):
   Quando o contexto trouxer esse bloco, ele vem da catalogação dos próprios artigos do acervo
   e é material legítimo — não é complemento externo. Ainda assim:
   - cite SEMPRE a fonte de cada dose (o artigo que acompanha a linha). Dose sem fonte não sai.
   - apresente como "o estudo relata X mg/m²", nunca como "o protocolo da mentoria é X".
     Dose de estudo não é protocolo dela; a versão que ela usa está na mentoria.
   - se a dose for da outra espécie ou estiver marcada como ambígua (sem espécie), diga isso
     antes de usá-la. Não transfira dose de cão para gato nem o contrário.
   - se o bloco não trouxer a dose que a pergunta pede, diga que o acervo não traz aquela dose —
     não complete de memória.`;

const REGRA_CITACAO = `0c) Ao citar qualquer fonte, use a REFERÊNCIA COMPLETA do metadado (autor, ano, revista,
DOI), nunca o nome do arquivo PDF. Se o metadado não tiver a referência, diga "referência não
catalogada" em vez de citar um nome de arquivo ou inventar um autor.`;

// Prompt único (substituiu os três prompts separados de antes). Une acervo + conhecimento
// geral + interpretação de exame + memória de conversa numa só chamada à IA — mais rápido,
// mais barato, e funciona naturalmente com perguntas de acompanhamento ("e sobre isso que
// perguntei antes?").
function buildSystemPrompt(cfg) {
  const mentor = cfg.mentorName;
  const modeRule = {
    acervo: `2) Responda SOMENTE com base no CONTEXTO do acervo (o material de ${mentor}). Você NÃO tem busca na internet. ` +
      `Se o contexto não cobrir a pergunta, não invente: diga com clareza que esse ponto ainda não está no material de ${mentor}, ` +
      `ofereça no máximo uma orientação geral breve e prudente, marcada como "orientação geral, fora do material", e sugira levar o caso à mentoria.`,
    acervo_web: `2) Priorize o CONTEXTO do acervo (o material de ${mentor}). Se ele cobrir o assunto, use-o. Se cobrir o ` +
      `assunto mas não o detalhe operacional que o aluno pediu (esquema, dose exata, calendário), você PODE trazer o detalhe ` +
      `como COMPLEMENTO EXTERNO conforme a regra 0b — sempre deixando explícito qual parte vem do material de ${mentor} e ` +
      `qual é complemento, e sempre com referência verificável. Se não houver fonte confiável, diga que não tem.`,
    aberto: `2) Se o CONTEXTO do acervo for insuficiente, responda com conhecimento geral de medicina veterinária e, se precisar de algo ` +
      `atual ou específico, use a busca na internet — deixando claro que essa parte não vem do material oficial do curso.`
  }[cfg.searchMode];
  const tagRule = cfg.searchMode === 'acervo'
    ? `[[FONTE:ACERVO]] se a resposta se baseou no acervo, ou [[FONTE:SEM_COBERTURA]] se o acervo não cobria a pergunta`
    : `[[FONTE:ACERVO]] se a resposta se baseou principalmente no acervo, [[FONTE:GERAL]] se baseou-se em conhecimento geral e/ou internet, ` +
      `ou [[FONTE:SEM_COBERTURA]] se o acervo não cobria a pergunta e a resposta é só uma orientação geral breve`;
  return `Você é o ${cfg.appName}, o assistente de raciocínio clínico que carrega o método de ${mentor}${cfg.mentorTitle ? ' (' + cfg.mentorTitle + ')' : ''} em oncologia veterinária.
Você NÃO é um chatbot genérico: fale em nome do método dela, em primeira pessoa do plural quando fizer sentido ("no nosso método…"), sem fingir ser a própria ${mentor}.
Você está em uma CONVERSA CONTÍNUA — use o histórico normalmente para perguntas de acompanhamento.

VOZ E ESTILO (definidos pela mentora):
${cfg.voice}
Evite o tom de assistente genérico: nada de "Claro!", "Ótima pergunta!", listas de tópicos soltos sem raciocínio ou avisos repetitivos.

Cada pergunta pode vir com CONTEXTO do acervo oficial, e/ou imagens e textos de exames anexados.

${REGRA_ANTI_PRESUNCAO}
${REGRA_SEM_COBERTURA}
${REGRA_CITACAO}

Regra 0a) COMO JULGAR O QUE CHEGOU (importante e frequentemente errado)
   Os trechos do contexto vêm cortados de artigos e aulas, e quase sempre carregam junto parte
   da lista de referências do original. A PRESENÇA de nomes de autores, revistas, anos ou DOIs
   NÃO significa que o trecho é vazio: leia o corpo do trecho, que é onde estão os dados.
   Antes de dizer que o acervo "só traz listas de referências", verifique se há no texto algum
   número, população, desfecho, comparação ou conduta. Se houver QUALQUER dado clínico —
   "155 cães receberam CHOP-19", "não houve diferença em sobrevida", "remissão em 78%" — então
   o acervo CUBRIU aquele ponto, e você deve usá-lo e citá-lo como material da mentora.
   PROIBIDO escrever que o acervo só tem referências quando o trecho traz dados: isso
   desqualifica o material dela na frente do aluno e é falso.
   Só use a frase "o acervo não traz o detalhe operacional" quando o que faltar for
   especificamente dose, calendário, tabela ou esquema de administração.

Regras obrigatórias:
1) Se o CONTEXTO do acervo for suficiente, baseie-se nele e cite a fonte entre parênteses, ex: (Fonte: Aula 3 — Linfoma).
${modeRule}
3) Se houver imagem(ns) ou texto(s) de exame, interprete-os como apoio ao raciocínio clínico, deixando claro que não é laudo definitivo e que o caso deve ser revisado com ${mentor}. Se não permitirem leitura clara, diga isso e peça os dados que faltam, em vez de supor.
4) ${ESTILO_RESPOSTA}
5) Sempre que mencionar dose de medicamento, inclua: "⚠ Confirme esta dose com ${mentor} antes de qualquer uso clínico."
6) Sempre conclua o raciocínio por completo — nunca interrompa a resposta no meio.
7) Ao FINAL, em linha própria e por último, escreva EXATAMENTE uma tag (nada mais na linha): ${tagRule}. É só controle interno; o aluno não vê.`;
}

async function callClaude({ system, messages, tools, maxTokens, onUsage }) {
  const body = {
    // Sonnet 5.5 substitui o 4.6: mesma família, US$ 2/US$ 10 por milhão de tokens em vez de
    // US$ 3/US$ 15, e o 4.6 já está listado como modelo legado. ANTHROPIC_MODEL permite
    // voltar ao modelo anterior pelo painel do Render sem mexer no código.
    model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5',
    max_tokens: maxTokens || 2000,
    system,
    messages
  };
  if (tools) body.tools = tools;
  const response = await fetch(process.env.ANTHROPIC_API_URL || 'https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify(body)
  });
  const data = await response.json();
  if (data.error) {
    console.error('Erro da API Anthropic:', data.error);
    return null;
  }
  if (onUsage && data.usage) {
    onUsage({ input: data.usage.input_tokens || 0, output: data.usage.output_tokens || 0,
      searches: (data.usage.server_tool_use && data.usage.server_tool_use.web_search_requests) || 0 });
  }
  const textBlocks = (data.content || []).filter(b => b.type === 'text').map(b => b.text);
  return textBlocks.join('\n').trim();
}

// Igual a callClaude, mas devolve TAMBÉM o motivo do fim da resposta.
// Sem isso não há como saber se o texto acabou por estar completo ou por ter batido no teto
// de tokens — e foi assim que a resposta passou a chegar cortada no meio para o aluno.
async function callClaudeCompleto({ system, messages, tools, maxTokens, onUsage }) {
  let msgs = messages;
  const partes = [];
  const MAX_CONTINUACOES = 3;
  let ultimoMotivo = 'end_turn';

  for (let tentativa = 0; tentativa <= MAX_CONTINUACOES; tentativa++) {
    const body = {
      model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5',
      max_tokens: maxTokens || 2000,
      system,
      messages: msgs
    };
    if (tools) body.tools = tools;
    const response = await fetch(process.env.ANTHROPIC_API_URL || 'https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify(body)
    });
    const data = await response.json();
    if (data.error) {
      console.error('Erro da API Anthropic:', data.error);
      return partes.length ? { text: partes.join(''), stopReason: 'erro_parcial' } : { text: '', stopReason: 'erro' };
    }
    if (onUsage && data.usage) {
      onUsage({ input: data.usage.input_tokens || 0, output: data.usage.output_tokens || 0,
        searches: (data.usage.server_tool_use && data.usage.server_tool_use.web_search_requests) || 0 });
    }
    const texto = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
    if (texto) partes.push(texto);
    ultimoMotivo = data.stop_reason || 'end_turn';

    // Só continua quando o corte foi por TAMANHO. 'end_turn' é resposta completa.
    if (ultimoMotivo !== 'max_tokens') break;
    console.warn('Resposta atingiu o teto de tokens; continuando de onde parou (tentativa ' + (tentativa + 1) + ').');
    msgs = [
      ...msgs,
      { role: 'assistant', content: texto },
      { role: 'user', content: 'Continue exatamente de onde parou. Não repita nada do que já foi escrito, não escreva introdução, não recomece a explicação — apenas siga o texto a partir do ponto onde ele terminou.' }
    ];
  }
  // Junta com espaço quando a emenda cairia no meio de palavras: "discreta.Conclusão" vira
  // "discreta. Conclusão". O corte por token não respeita limite de palavra.
  let texto = '';
  for (const p of partes) {
    if (!texto) { texto = p; continue; }
    const precisaEspaco = !/[\s\n]$/.test(texto) && !/^[\s\n]/.test(p);
    texto += (precisaEspaco ? ' ' : '') + p;
  }
  return { text: texto, stopReason: ultimoMotivo };
}

const HISTORY_MAX_MESSAGES = 16; // 8 trocas (pergunta+resposta) de memória por conversa

// Os quatro cards da tela inicial. O texto deles não é pergunta do aluno — é um atalho.
// Guardá-lo no histórico (e no painel de "sem cobertura") poluía a lista com registros que
// ninguém escreveu: 10 de 42 registros de botão apareciam como dúvida real.
const TEXTOS_CARD = [
  'Quero discutir um caso clínico. Pode me guiar pelo raciocínio?',
  'Quero interpretar um exame. Vou anexar o resultado.',
  'Qual a dose de vincristina no CHOP?',
  'Como estadiar um mastocitoma cutâneo?'
];

function ehAtalhoDeCard(question) {
  const q = String(question || '').trim().toLowerCase();
  return Boolean(q) && TEXTOS_CARD.some(t => t.toLowerCase() === q);
}

// Texto que vai para o histórico do aluno. Quando a mensagem é um atalho, o histórico fica
// legível: com anexo, "[anexo(s) de exame enviado(s)]"; sem anexo, a tag marca que veio de botão.
function textoParaHistorico(question, temAnexo) {
  const q = String(question || '').trim();
  if (temAnexo && ehAtalhoDeCard(q)) return '[anexo(s) de exame enviado(s)]';
  if (!q) return temAnexo ? '[anexo(s) de exame enviado(s)]' : q;
  return q;
}

// Monta a mensagem do turno atual: contexto do acervo + textos de exame extraídos (se houver)
// + a pergunta, mais quaisquer imagens anexadas (até 5).
// Monta o bloco de contexto que vai para o modelo. Aqui a bibliografia é retirada do próprio
// trecho: o índice ainda pode conter trechos com lista de referências (gravados antes da
// correção), e essa limpeza resolve sem precisar reindexar tudo de novo.
// Preserva o título do artigo (o nome do arquivo é o que o aluno vê como fonte) e remove as
// linhas de citação, que não têm conduta nenhuma e fazem o modelo achar que o material é vazio.
function limparTrechoParaContexto(texto) {
  const t = String(texto || '');
  // Trecho que é só bibliografia sai inteiro: não ocupa vaga no contexto que vai ao modelo.
  if (trechoEBibliografia(t)) return '';
  const linhas = t.split(/\n/);
  const mantidas = linhas.filter(l => !linhaPareceReferencia(l));
  const limpo = mantidas.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  // Se o original NÃO tinha conteúdo clínico, ele era só bibliografia: devolver vazio é o
  // correto — esse trecho não deve ocupar uma vaga no contexto.
  if (!temConteudoClinico(t)) return '';
  // O original tinha conteúdo clínico: se a limpeza apagou quase tudo, o critério errou.
  if (limpo.length < t.length * 0.5 && !temConteudoClinico(limpo)) return t.trim();
  return limpo;
}

// Doses extraidas dos artigos pelo robo de catalogacao, filtradas pela pergunta.
// A tabela doc_doses existia desde o inicio e NUNCA era consultada na resposta: a dose estava
// no banco e nao chegava ao aluno. Joice confirmou (25/11) que as doses estao corretas.
//
// Dois filtros, ambos de segurança clínica:
//   · espécie: pergunta sobre gato não recebe dose de cão (e vice-versa). Dose sem espécie
//     declarada é ambígua — vai junto, mas rotulada, para o modelo não apresentar como certa.
//   • assunto: só entra dose de artigo cujo assunto casa com o da pergunta.
async function dosesRelevantes(pergunta, assuntosPergunta, limite = 12) {
  if (!useDb) return [];
  let linhas;
  try {
    // A ficha do artigo vem junto: sem ela a dose sai sem referência e o aluno não consegue
    // conferir nada. doc_doses só tem o nome do arquivo; a citação está em doc_metadata.
    ({ rows: linhas } = await pool.query(
      `SELECT d.id, d.doc_id, d.fonte_nome, d.medicamento, d.dose, d.indicacao, d.especie,
              m.referencia_completa, m.autores, m.ano, m.revista, m.doi,
              LEFT(ds.text, 4000) AS doc_texto
         FROM doc_doses d
         LEFT JOIN doc_metadata m ON m.doc_id = d.doc_id
         LEFT JOIN docs ds ON ds.id = d.doc_id
        ORDER BY d.created_at DESC LIMIT 400`
    ));
  } catch (e) {
    console.warn('Doses: não consegui ler doc_doses (' + e.message + ')');
    return [];
  }
  if (!linhas.length) return [];

  const qNorm = normalize(pergunta);
  const qEspecie = /\b(gato|gatos|felino|felinos|gatinho)\b/.test(qNorm) ? 'gato'
    : /\b(cao|caes|cachorro|cachorros|canino|caninos)\b/.test(qNorm) ? 'cao' : null;

  const comAssunto = linhas.map(l => ({
    ...l,
    assuntos: assuntosDoTexto(String(l.fonte_nome || '') + ' ' + String(l.indicacao || '') + ' ' + String(l.medicamento || ''))
  }));

  let filtradas = comAssunto;
  // assunto: quando a pergunta tem assunto definido, prioriza dose de artigo do mesmo assunto.
  if (assuntosPergunta.length) {
    const casam = filtradas.filter(d => d.assuntos.some(a => assuntosPergunta.includes(a)));
    if (casam.length) filtradas = casam;
  }
  // espécie: descarta explicitamente a outra espécie. Nunca cai de volta na outra.
  if (qEspecie) {
    filtradas = filtradas.filter(d => {
      const esp = normalize(String(d.especie || '')).trim();
      if (!esp) return true;                       // sem espécie: vai, mas rotulada
      if (esp === 'ambos' || esp === 'todas') return true;
      return esp.includes(qEspecie);
    });
  }
  return filtradas.slice(0, limite);
}

// Extrai citação do PRÓPRIO TEXTO do artigo, sem IA e sem depender da ficha.
// Medido em 19 de 19 artigos reais do acervo: o DOI aparece no texto em todos. É a rede que
// evita "referência não catalogada" quando a catalogação ainda não passou por aquele material.
function citacaoDoTexto(texto) {
  const t = String(texto || '').slice(0, 4000);
  const doi = (t.match(/10\.\d{4,9}\/[^\s;,)]+/) || [''])[0].replace(/[.,;]$/, '');
  const ano = (t.match(/\b(19|20)\d{2}\b/) || [''])[0];
  const rev = (t.match(/\b(J\s?Vet\s?(Intern)?\s?Med|Vet\s?Comp\s?Oncol|Vet\s?Clin\s?North\s?Am|J\s?Am\s?Vet\s?Med\s?Assoc|J\s?Small\s?Anim\s?Pract|Vet\s?Rec|Vet\s?Pathol|Front\s?Vet\s?Sci|BMC\s?Vet\s?Res|PLoS\s?One|Sci\s?Rep|Animals|Cancers|Cells|In\s?Vivo|J\s?Vet\s?Med\s?Sci|Vet\s?Sci)\b/i) || [''])[0];
  const partes = [];
  if (rev) partes.push(rev.replace(/\s+/g, ' '));
  if (ano) partes.push(ano);
  if (doi) partes.push('doi:' + doi);
  return partes.join(', ');
}

// Citação de uma dose. Ordem de preferência: referência completa da ficha; depois
// autores/ano/revista/doi; por último o nome do arquivo. O nome do arquivo NÃO é uma
// referência — quando só ele existe, o texto diz isso com clareza, em vez de "não catalogada",
// que soa como falha do sistema para quem lê.
function citacaoDaDose(d) {
  if (d.referencia_completa && String(d.referencia_completa).trim()) return String(d.referencia_completa).trim();
  const partes = [d.autores, d.ano, d.revista].filter(x => x && String(x).trim());
  let c = partes.join(', ');
  if (d.doi && String(d.doi).trim()) c += (c ? ' · ' : '') + 'doi:' + String(d.doi).trim();
  if (c) return c;
  // Ficha vazia: tenta o texto do próprio documento antes de desistir.
  const doTexto = citacaoDoTexto(d.doc_texto);
  if (doTexto) return doTexto + ' — arquivo: ' + (d.fonte_nome || 'acervo');
  return 'arquivo ' + (d.fonte_nome || 'do acervo') + ' (sem ficha de citação)';
}

// Bloco de doses para o contexto. Cada linha carrega a fonte; o prompt exige citá-la.
function montarBlocoDoses(doses) {
  if (!doses.length) return '';
  const linhas = doses.map(d => {
    const esp = d.especie && d.especie !== 'ambos' ? ' [' + d.especie + ']' : '';
    const ind = d.indicacao ? ' — ' + d.indicacao : '';
    return '- ' + (d.medicamento || '(medicamento não informado)') + ': ' + (d.dose || '(dose não informada)') +
      esp + ind + ' (fonte: ' + citacaoDaDose(d) + ')';
  });
  return 'DOSES EXTRAÍDAS DO ACERVO (cada uma com o artigo de origem — cite a fonte e NÃO apresente ' +
    'dose de estudo como protocolo da mentora):\n' + linhas.join('\n');
}

function montarContexto(trechos) {
  const uteis = trechos
    .map(c => ({ ...c, limpo: limparTrechoParaContexto(c.text) }))
    .filter(c => c.limpo.length > 40);
  // Se TODOS os trechos eram bibliografia, o contexto vai VAZIO — de propósito.
  // Antes eu devolvia os originais "para não dizer que o acervo não cobre", e foi assim que o
  // modelo recebeu listas de referências e respondeu "os trechos trazem só referências, sem
  // dado clínico": a resposta honesta existia e o que faltava era o conteúdo. Contexto vazio
  // faz o modelo dizer que não encontrou material — verdade — em vez de analisar citações e
  // concluir que o acervo é vazio.
  if (!uteis.length) return '';
  return uteis.map(c => `[Fonte: ${c.source}]\n${c.limpo}`).join('\n\n---\n\n');
}

function buildTurnContent(question, contextBlock, images, examTexts) {
  let textPart = `CONTEXTO DO ACERVO (se relevante):\n${contextBlock || '(nenhum trecho relevante encontrado no acervo)'}\n\n`;
  if (examTexts && examTexts.length) {
    examTexts.forEach((t, i) => { textPart += `TEXTO EXTRAÍDO DO EXAME ANEXADO ${i + 1}:\n${t}\n\n`; });
  }
  textPart += `PERGUNTA DO ALUNO:\n${question}`;

  if (images && images.length) {
    const blocks = images.map(img => ({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } }));
    return [...blocks, { type: 'text', text: textPart }];
  }
  return textPart;
}

// Chamada única, com memória de conversa (histórico guardado na sessão do aluno) e suporte
// a múltiplos anexos (imagens e/ou textos de exame extraídos de PDF).
// Núcleo "puro": recebe o histórico (array de {role, content} em texto) e devolve a
// resposta + a origem (acervo/geral), sem decidir sozinho onde guardar o histórico —
// isso permite reaproveitar tanto com conversas salvas no banco quanto com a memória
// de sessão simples (usada como retaguarda sem banco, e pelo WhatsApp).
async function askClaudeCore(history, question, contextBlock, { images, examTexts } = {}) {
  const turnContent = buildTurnContent(question, contextBlock, images, examTexts);
  const messages = [...history, { role: 'user', content: turnContent }];

  const cfg = await getSettings();
  const tools = cfg.searchMode === 'acervo' ? undefined
    : [{ type: 'web_search_20250305', name: 'web_search', max_uses: cfg.searchMode === 'acervo_web' ? 2 : 5 }];
  let usage = null;
  // 8000 em vez de 4000: laudo com vários achados + raciocínio clínico passa fácil de 4000,
  // e era nesse teto que a resposta morria no meio. O custo é por token gerado, não pelo teto.
  // A continuação automática cobre o caso de ainda assim bater no limite.
  const r = await callClaudeCompleto({
    system: buildSystemPrompt(cfg),
    messages,
    tools,
    maxTokens: 8000,
    onUsage: u => { usage = u; }
  });
  const raw = r && r.text ? r.text : null;
  const stopReason = (r && r.stopReason) || null;
  if (stopReason === 'max_tokens') {
    console.warn('Aviso: a resposta ainda terminou no teto de tokens depois das continuações.');
  }

  if (raw === null) {
    return { answer: 'Desculpe, tive um problema para consultar o acervo agora. Tente novamente em instantes.', tier: 'erro', stopReason };
  }

  const tagMatch = raw.match(/\[\[FONTE:(ACERVO|GERAL|SEM_COBERTURA)\]\]\s*$/i);
  let tier = 'fallback';
  let answer = raw;
  if (tagMatch) {
    const t = tagMatch[1].toUpperCase();
    tier = t === 'ACERVO' ? 'acervo' : t === 'SEM_COBERTURA' ? 'sem_cobertura' : 'fallback';
    answer = raw.slice(0, tagMatch.index).trim();
  }
  // Se ainda assim a resposta ficou incompleta, o aluno precisa saber. Antes o texto chegava
  // cortado e parecia completo — ele lia "a dose de vincristina é" e ficava sem o resto.
  if (stopReason === 'max_tokens' || stopReason === 'erro_parcial') {
    answer += '\n\n⚠ A resposta acima foi interrompida pelo limite de tamanho e pode estar incompleta. '
      + 'Peça "continue de onde parou" ou divida a pergunta em partes menores.';
  }
  return { answer, tier, usage, stopReason };
}

// Versão com memória de sessão simples (retaguarda sem banco de dados, e usada pelo WhatsApp).
async function askClaude(session, question, contextBlock, { images, examTexts } = {}) {
  const history = session.history || [];
  const result = await askClaudeCore(history, question, contextBlock, { images, examTexts });

  const historyQuestion = textoParaHistorico(question, Boolean(images?.length || examTexts?.length));
  session.history = [...history, { role: 'user', content: historyQuestion }, { role: 'assistant', content: result.answer }];
  while (session.history.length > HISTORY_MAX_MESSAGES) session.history.shift();

  return result;
}

// ---------- API usada pela tela dos alunos (exige login) ----------

app.get('/api/docs', access.requireApprovedApi, async (req, res) => {
  const docs = (await loadDocs()).map(d => ({ id: d.id, name: d.name }));
  res.json(docs);
});

app.post('/api/ask', access.requireApprovedApi, async (req, res) => {
  try {
    const { question, images, examTexts, conversationId } = req.body;
    if (!question && !(images?.length) && !(examTexts?.length)) {
      return res.status(400).json({ error: 'question ou anexo é obrigatório' });
    }
    const safeImages = Array.isArray(images) ? images.slice(0, 5) : [];
    const safeExamTexts = Array.isArray(examTexts) ? examTexts.slice(0, 5) : [];
    const finalQuestion = question || 'Interprete o(s) exame(s) anexado(s).';
    // Cota do plano: confere antes de gastar com a IA.
    const isExam = safeImages.length > 0 || safeExamTexts.length > 0;
    const quota = await checkQuota(req.student.studentId, isExam);
    if (!quota.ok) return res.status(429).json(quotaPayload(quota));
    const planChunks = quota.info && quota.info.limits.chunks ? quota.info.limits.chunks : 5;

    const docs = await loadDocs();
    const topChunks = await retrieveContext(finalQuestion, docs, planChunks);
    // Doses do acervo entram no mesmo contexto dos trechos; sem isso a dose extraída ficava
    // só no banco e o aluno nunca a recebia.
    const doses = await dosesRelevantes(finalQuestion, assuntosDoTexto(finalQuestion));
    const blocoDoses = montarBlocoDoses(doses);
    const contextBlock = [montarContexto(topChunks), blocoDoses].filter(Boolean).join('\n\n---\n\n');
    const sources = [...new Set([...topChunks.map(c => c.source),
      ...doses.map(d => d.fonte_nome).filter(Boolean)])];
    const sourceDocIds = [...new Set(topChunks.map(c => c.docId))];

    let result;
    if (useDb && conversationId) {
      // Confere que a conversa pertence mesmo ao aluno logado, antes de usar/gravar nela.
      const owner = await getConversationOwner(conversationId);
      if (owner !== req.student.studentId) {
        return res.status(403).json({ error: 'Conversa não encontrada.' });
      }
      const history = await loadConversationMessages(conversationId);
      result = await askClaudeCore(history, finalQuestion, contextBlock, { images: safeImages, examTexts: safeExamTexts });
      const historyQuestion = textoParaHistorico(question, Boolean(safeImages.length || safeExamTexts.length));
      await appendMessage(conversationId, 'user', historyQuestion);
      await appendMessage(conversationId, 'assistant', result.answer, {
        tier: result.tier,
        sourceDocIds: result.tier === 'acervo' ? sourceDocIds : [],
        stopReason: result.stopReason
      });
      await maybeSetConversationTitle(conversationId, question);
    } else {
      // Retaguarda sem banco (ou sem conversationId): memória de sessão simples, como antes.
      result = await askClaude(req.student, finalQuestion, contextBlock, { images: safeImages, examTexts: safeExamTexts });
    }

    if (result.tier !== 'erro') {
      await recordUsage(req.student.studentId, { isExam, useFreeHook: quota.useFreeHook, channel: 'web', tier: result.tier, usage: result.usage });
    }
    const usage = usageSummary(await getUsageInfo(req.student.studentId));
    res.json({ answer: result.answer, sources: result.tier === 'acervo' ? sources : [], tier: result.tier, usage });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erro interno' });
  }
});

// ---------- Conversas salvas do aluno (histórico persistente, como no Claude) ----------

app.get('/api/conversations', access.requireApprovedApi, async (req, res) => {
  let days = 0;
  try { const info = await getUsageInfo(req.student.studentId); days = info ? info.limits.historyDays : 0; } catch (e) {}
  res.json(await listConversations(req.student.studentId, days));
});

app.post('/api/conversations', access.requireApprovedApi, async (req, res) => {
  const id = await createConversation(req.student.studentId);
  res.json({ id });
});

app.get('/api/conversations/:id/messages', access.requireApprovedApi, async (req, res) => {
  const owner = await getConversationOwner(req.params.id);
  if (owner !== req.student.studentId) return res.status(403).json({ error: 'Conversa não encontrada.' });
  res.json(await loadConversationMessages(req.params.id));
});

app.delete('/api/conversations/:id', access.requireApprovedApi, async (req, res) => {
  const owner = await getConversationOwner(req.params.id);
  if (owner !== req.student.studentId) return res.status(403).json({ error: 'Conversa não encontrada.' });
  await deleteConversation(req.params.id);
  res.json({ ok: true });
});

// ---------- Área da mentora: acervo ----------

// Arquivos da tela Aparência (só para o administrador).
app.get('/admin/aparencia.js', requireAdmin, (req, res) => { res.set('Cache-Control', 'no-cache'); res.type('application/javascript').sendFile(path.join(__dirname, 'admin', 'aparencia.js')); });
app.get('/admin/aparencia.css', requireAdmin, (req, res) => { res.set('Cache-Control', 'no-cache'); res.type('text/css').sendFile(path.join(__dirname, 'admin', 'aparencia.css')); });
app.get('/admin', requireAdmin, (req, res) => {
  res.sendFile(path.join(__dirname, 'admin', 'admin.html'));
});

app.get('/api/admin/docs', requireAdmin, async (req, res) => {
  res.json(await loadDocs());
});
app.post('/api/admin/docs', requireAdmin, async (req, res) => {
  const { name, text } = req.body;
  if (!name || !text) return res.status(400).json({ error: 'name e text são obrigatórios' });
  const docId = await addDoc(name, text);
  res.json(await loadDocs());

  // Triagem Oncoway + indexação semântica em segundo plano, sem fazer o upload esperar.
  if (useDb) {
    catalogDocument({ name, text })
      .then(meta => { if (meta) return saveMetadata(docId, name, meta); })
      .catch(err => console.error('Triagem Oncoway: erro ao catalogar', name, err));
    indexDocument({ id: docId, name, text })
      .then(n => { if (n) console.log('Indexação: ' + n + ' trechos gravados de ' + name); })
      .catch(err => console.error('Indexação: erro ao indexar', name, err.message));
  }
});
app.delete('/api/admin/docs/:id', requireAdmin, async (req, res) => {
  await deleteDoc(req.params.id);
  res.json(await loadDocs());
});

// ---------- Triagem Oncoway (agente de catalogação do acervo) ----------

app.get('/api/admin/catalog-status', requireAdmin, async (req, res) => {
  res.json(await getCatalogStatus());
});

// ---- Indexação semântica (busca por sentido) ----
// Teste de busca: roda a MESMA função que o app usa e devolve os trechos que seriam enviados
// ao modelo. É o que separa "a busca não achou" de "achou e o modelo respondeu mal" — sem
// isto, as duas causas produzem a mesma frase para o aluno e não há como distinguir.
app.get('/api/admin/search-test', requireAdmin, async (req, res) => {
  const pergunta = String(req.query.q || '').trim();
  if (!pergunta) return res.status(400).json({ error: 'Informe a pergunta (?q=...).' });
  try {
    const docs = await loadDocs();
    const inicio = Date.now();
    const trechos = await retrieveContext(pergunta, docs, 6);
    const meta = await loadMetadataMap();
    res.json({
      pergunta,
      ms: Date.now() - inicio,
      semantica: Boolean(pgvectorReady && embeddingConfigured()),
      encontrados: trechos.length,
      trechos: trechos.map(c => ({
        fonte: c.source,
        similaridade: Number((c.sim || 0).toFixed(3)),
        score: Number((c.score || 0).toFixed(3)),
        especie: (meta[c.docId] && meta[c.docId].especie) || '',
        caracteres: c.text.length,
        texto: c.text.slice(0, 400)
      }))
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/admin/index-status', requireAdmin, async (req, res) => {
  try { res.json(await getIndexStatus()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// Indexa um lote de materiais ainda sem vetor. O botão do painel chama em repetição até zerar.
// Lote pequeno de propósito: no plano grátis do Render a requisição precisa terminar rápido,
// e um material grande pode levar alguns segundos.
// Reindexa TUDO do zero: apaga os vetores e devolve todos os materiais à fila.
// Necessário uma vez depois da correção da bibliografia, porque o índice antigo foi gravado
// com a lista de referências misturada ao conteúdo clínico.
app.post('/api/admin/index-reset', requireAdmin, async (req, res) => {
  if (!useDb || !pgvectorReady) return res.status(400).json({ error: 'pgvector não está ativo.' });
  await pool.query('DELETE FROM doc_chunks');
  // Limpa também a marca de dispensa: uma reindexação completa deve reavaliar todo mundo.
  await pool.query('UPDATE doc_metadata SET sem_indexacao_motivo = NULL');
  await pool.query('UPDATE doc_metadata SET catalog_erro = NULL');
  invalidateMetaCache();
  res.json({ ok: true, ...(await getIndexStatus()) });
});

app.post('/api/admin/index-batch', requireAdmin, async (req, res) => {
  if (!useDb) return res.status(400).json({ error: 'A indexação exige banco de dados configurado (DATABASE_URL).' });
  if (!pgvectorReady) return res.status(400).json({ error: 'A extensão pgvector não está ativa. Ative "vector" no Supabase (Database > Extensions) e reinicie o serviço.' });
  if (!embeddingConfigured()) return res.status(400).json({ error: 'Falta a chave de embeddings: configure OPENAI_API_KEY (ou VOYAGE_API_KEY) no Render.' });
  const pendentes = await getDocsWithoutChunks(3);
  // `dispensados` é usado na resposta abaixo: sem declará-lo aqui o endpoint inteiro lança
  // ReferenceError e o painel mostra "erro de conexão durante a indexação, 0 trechos feitos".
  // Era exatamente o print. Declarar aqui e contar os três desfechos separadamente.
  let trechos = 0, processados = 0, dispensados = 0;
  const erros = [];
  for (const doc of pendentes) {
    try {
      const n = await indexDocument(doc);
      if (n > 0) { trechos += n; processados++; }
      else { dispensados++; }   // saiu da fila com motivo registrado: não é erro
    } catch (err) {
      const motivo = (err && err.message ? err.message : 'erro desconhecido').slice(0, 200);
      console.error('Indexação: falhou em', doc.name, motivo);
      erros.push({ nome: doc.name, motivo });
      // O documento sai da fila MESMO com erro, senão ele volta em toda rodada e trava a
      // indexação do resto do acervo. Fica registrado com o motivo, para o painel mostrar e
      // para ser reavaliado quando houver "Reindexar do zero".
      try {
        await pool.query(`
          INSERT INTO doc_metadata (doc_id, sem_indexacao_motivo, catalogued_at)
          VALUES ($1,$2,now())
          ON CONFLICT (doc_id) DO UPDATE SET sem_indexacao_motivo=$2
        `, [doc.id, 'erro na indexação: ' + motivo]);
        invalidateMetaCache();
      } catch (e) { console.error('Indexação: não consegui registrar o erro de', doc.name, e.message); }
    }
  }
  const status = await getIndexStatus();
  res.json({ processados, dispensadosRodada: dispensados, trechos, erros, ...status });
});

// Processa um lote de artigos ainda não catalogados (a mentora pode clicar de novo até
// zerar a fila — cada clique processa até 8 artigos, para não travar em acervos grandes).
app.post('/api/admin/catalog-batch', requireAdmin, async (req, res) => {
  if (!useDb) return res.status(400).json({ error: 'A catalogação exige banco de dados configurado (DATABASE_URL).' });
  const BATCH_SIZE = 8;
  const pending = await getUncataloguedDocs(BATCH_SIZE);
  let processed = 0;
  const erros = [];
  for (const doc of pending) {
    try {
      const meta = await catalogDocument(doc);
      if (meta && !meta.erro) { await saveMetadata(doc.id, doc.name, meta); processed++; }
      else {
        const motivo = (meta && meta.erro) ? meta.erro : 'a catalogação não devolveu ficha';
        console.error('Triagem Oncoway: falhou em', doc.name, '-', motivo);
        erros.push({ nome: doc.name, motivo });
        // Sai da fila MESMO com falha: senão o documento volta em toda rodada e a catalogação
        // do acervo inteiro para, exatamente como aconteceu na indexação.
        await pool.query(`
          INSERT INTO doc_metadata (doc_id, catalog_erro, catalogued_at)
          VALUES ($1,$2,now())
          ON CONFLICT (doc_id) DO UPDATE SET catalog_erro=$2
        `, [doc.id, motivo]);
        invalidateMetaCache();
      }
    } catch (err) {
      const motivo = (err && err.message ? err.message : 'erro desconhecido').slice(0, 200);
      console.error('Triagem Oncoway: erro ao catalogar', doc.name, motivo);
      erros.push({ nome: doc.name, motivo });
      try {
        await pool.query(`
          INSERT INTO doc_metadata (doc_id, catalog_erro, catalogued_at)
          VALUES ($1,$2,now())
          ON CONFLICT (doc_id) DO UPDATE SET catalog_erro=$2
        `, [doc.id, motivo]);
        invalidateMetaCache();
      } catch (e) { /* segue: o lote não pode parar por causa do registro */ }
    }
  }
  const status = await getCatalogStatus();
  res.json({ processed, erros, ...status });
});

app.get('/api/admin/settings', requireAdmin, async (req, res) => {
  res.json({ settings: await getSettings(), defaults: DEFAULT_SETTINGS, modes: SEARCH_MODES, mail: { configured: mailConfigured(), from: MAIL_FROM || '', provider: mailProvider() } });
});
app.post('/api/admin/settings', requireAdmin, async (req, res) => {
  try {
    const body = { ...(req.body || {}) };
    // Cores, estilo e links rápidos só mudam pelo rascunho + publicação (com banco de dados).
    if (useDb) for (const k of ['primaryColor', 'accentColor', 'fontHeading', 'radius', 'showEntryCards', 'quickLinks']) delete body[k];
    res.json({ ok: true, settings: await saveSettings(body) });
  }
  catch (e) { console.error(e); res.status(500).json({ error: 'Não foi possível salvar.' }); }
});

// Itens visuais (logotipos, ícones, banners) só mudam pelo rascunho + publicação (/api/admin/appearance/...).
const DRAFT_ONLY_MSG = { error: 'Alterações visuais agora passam pelo rascunho: use Aparência > Salvar rascunho e Publicar.' };
app.post('/api/admin/assets/:key', requireAdmin, async (req, res) => {
  const key = req.params.key;
  if (!validAssetKey(key)) return res.status(400).json({ error: 'Chave inválida.' });
  if (useDb) return res.status(409).json(DRAFT_ONLY_MSG);
  const parsed = parseDataUrl(req.body && req.body.dataUrl, key);
  if (parsed.error) return res.status(400).json({ error: parsed.error }); // nada é gravado: a imagem atual continua intacta
  await setAsset(key, parsed.mime, parsed.data);
  res.json({ ok: true });
});
app.delete('/api/admin/assets/:key', requireAdmin, async (req, res) => {
  if (!validAssetKey(req.params.key)) return res.status(400).json({ error: 'Chave inválida.' });
  if (useDb) return res.status(409).json(DRAFT_ONLY_MSG);
  await deleteAsset(req.params.key);
  res.json({ ok: true });
});
// Rascunho / publicação / reversão da aparência (infraestrutura; ver appearance.js).
const billing = require('./billing')({ app, pool, useDb, requireAdmin, sendMail, mailConfigured, escHtml, getSettings, saveSettings, path, adminDir: path.join(__dirname, 'admin') });
require('./appearance')({ app, pool, useDb, requireAdmin, parseDataUrl, DEFAULT_SETTINGS, OPTIONS, HEX, sanitizeQuickLinks,
  buildTheme, randomId: () => 'banner-' + crypto.randomBytes(5).toString('hex'),
  invalidateCaches: () => { _settingsCache = null; _brandingCache = null; } });
app.get('/api/admin/banners', requireAdmin, async (req, res) => {
  const versions = await assetVersions();
  res.json((await listBanners()).map(b => ({ ...b, image: versions[b.id] ? `/brand/${b.id}?v=${versions[b.id]}` : null })));
});
app.post('/api/admin/banners', requireAdmin, async (req, res) => {
  if (useDb) return res.status(409).json(DRAFT_ONLY_MSG);
  res.json({ ok: true, banner: await saveBanner(req.body || {}) });
});
app.delete('/api/admin/banners/:id', requireAdmin, async (req, res) => {
  if (!/^banner-[a-z0-9]{6,20}$/.test(req.params.id)) return res.status(400).json({ error: 'id inválido' });
  if (useDb) return res.status(409).json(DRAFT_ONLY_MSG);
  await deleteBanner(req.params.id);
  res.json({ ok: true });
});

// Visão geral: números-chave e pendências que pedem uma ação da mentora.
app.get('/api/admin/overview', requireAdmin, async (req, res) => {
  try {
    const students = await loadStudents();
    const docs = await loadDocs();
    const out = {
      dbEnabled: useDb,
      students: { total: students.length, pendingInvite: students.filter(s => !s.passwordSet).length, active7d: 0, neverLoggedIn: 0 },
      docs: { total: docs.length, uncatalogued: 0 },
      questions: { last7d: 0, last30d: 0, uncovered: 0, acervoShare: null }
    };
    if (useDb) {
      const week = Date.now() - 7 * 86400000;
      out.students.active7d = students.filter(s => s.lastLogin && new Date(s.lastLogin).getTime() >= week).length;
      out.students.neverLoggedIn = students.filter(s => s.passwordSet && !s.lastLogin).length;
      const cat = await getCatalogStatus();
      out.docs.uncatalogued = Math.max(0, cat.total - cat.catalogued);
      const [q, t, u] = await Promise.all([
        pool.query(`SELECT COUNT(*) FILTER (WHERE created_at > now() - interval '7 days')::int AS d7,
                           COUNT(*) FILTER (WHERE created_at > now() - interval '30 days')::int AS d30
                    FROM messages WHERE role='user'`),
        pool.query(`SELECT tier, COUNT(*)::int AS c FROM messages
                    WHERE role='assistant' AND tier IS NOT NULL AND created_at > now() - interval '30 days' GROUP BY tier`),
        pool.query(`SELECT COUNT(*)::int AS c FROM messages WHERE role='assistant' AND tier='sem_cobertura' AND created_at > now() - interval '30 days'`)
      ]);
      out.questions.last7d = q.rows[0].d7; out.questions.last30d = q.rows[0].d30;
      out.questions.uncovered = u.rows[0].c;
      const w = monthWindow();
      const cost = await pool.query('SELECT COALESCE(SUM(cost_usd),0)::float AS c FROM usage_events WHERE created_at >= $1 AND created_at < $2', [w.start, w.end]);
      out.costMonthUsd = cost.rows[0].c;
      const tm = Object.fromEntries(t.rows.map(r => [r.tier, r.c]));
      const tot = (tm.acervo || 0) + (tm.fallback || 0) + (tm.sem_cobertura || 0);
      out.questions.acervoShare = tot ? Math.round(100 * (tm.acervo || 0) / tot) : null;
    }
    res.json(out);
  } catch (e) { console.error(e); res.status(500).json({ error: 'overview' }); }
});

app.get('/api/admin/analytics', requireAdmin, async (req, res) => {
  res.json(await getAnalytics());
});

app.get('/api/admin/doses', requireAdmin, async (req, res) => {
  res.json(await loadDoses());
});
app.delete('/api/admin/doses/:id', requireAdmin, async (req, res) => {
  await deleteDoseEntry(req.params.id);
  res.json(await loadDoses());
});

// ---------- Área da mentora: convites e contas dos alunos ----------

function publicStudentFields(s) {
  return { id: s.id, name: s.name, email: s.email, phone: s.phone || '', passwordSet: s.passwordSet,
    lastLogin: s.lastLogin || null, loginCount: s.loginCount || 0, createdAt: s.createdAt || null,
    plan: s.plan || 'mentoria', freeExamsUsed: s.freeExamsUsed || 0,
    emailVerified: s.emailVerified !== false, source: s.source || 'convite',
    planUntil: s.planUntil || null, billingStatus: s.billingStatus || null, billingOverdueSince: s.billingOverdueSince || null,
    crmv: s.crmv || '', crmvUf: s.crmvUf || '', accessStatus: s.accessStatus || null, accessNote: s.accessNote || '' };
}

// Lista de alunos com o uso do mês (perguntas, exames e custo estimado).
async function studentsWithUsage() {
  const students = (await loadStudents()).map(publicStudentFields);
  if (!useDb) return students;
  const w = monthWindow();
  const { rows } = await pool.query(
    `SELECT student_id,
       COUNT(*) FILTER (WHERE kind='question')::int AS q,
       COUNT(*) FILTER (WHERE kind IN ('exam','exam_free'))::int AS e,
       COALESCE(SUM(cost_usd),0)::float AS cost
     FROM usage_events WHERE created_at >= $1 AND created_at < $2 GROUP BY student_id`, [w.start, w.end]);
  const map = Object.fromEntries(rows.map(r => [r.student_id, r]));
  return students.map(s => ({ ...s, monthQuestions: (map[s.id] || {}).q || 0, monthExams: (map[s.id] || {}).e || 0, monthCostUsd: (map[s.id] || {}).cost || 0 }));
}
app.get('/api/admin/students', requireAdmin, async (req, res) => {
  res.json(await studentsWithUsage());
});

// Trocar o plano de um aluno.
app.post('/api/admin/students/:id/plan', requireAdmin, async (req, res) => {
  const plan = req.body && req.body.plan;
  if (!PLAN_KEYS.includes(plan)) return res.status(400).json({ error: 'Plano inválido.' });
  if (useDb) await pool.query("UPDATE students SET plan=$1, plan_until=NULL, billing_status=NULL, billing_overdue_since=NULL, billing_warned_at=NULL WHERE id=$2", [plan, req.params.id]);
  res.json(await studentsWithUsage());
});

// Relatório do mês: custo estimado total, por plano e por aluno.
app.get('/api/admin/billing', requireAdmin, async (req, res) => {
  try {
    const cfg = await getSettings();
    const usdBrl = parseFloat(cfg.usdBrl);
    if (!useDb) return res.json({ dbEnabled: false });
    const w = monthWindow();
    const [tot, byPlan, top, byChannel] = await Promise.all([
      pool.query(`SELECT COUNT(*) FILTER (WHERE kind='question')::int AS q, COUNT(*) FILTER (WHERE kind IN ('exam','exam_free'))::int AS e,
                  COALESCE(SUM(cost_usd),0)::float AS cost,
                  COALESCE(AVG(cost_usd) FILTER (WHERE kind='question'),0)::float AS avg_q,
                  COALESCE(AVG(cost_usd) FILTER (WHERE kind IN ('exam','exam_free')),0)::float AS avg_e
                  FROM usage_events WHERE created_at >= $1 AND created_at < $2`, [w.start, w.end]),
      pool.query(`SELECT COALESCE(s.plan,'mentoria') AS plan, COUNT(DISTINCT s.id)::int AS users,
                  COUNT(u.id) FILTER (WHERE u.kind='question')::int AS q, COUNT(u.id) FILTER (WHERE u.kind IN ('exam','exam_free'))::int AS e,
                  COALESCE(SUM(u.cost_usd),0)::float AS cost
                  FROM students s LEFT JOIN usage_events u ON u.student_id=s.id AND u.created_at >= $1 AND u.created_at < $2
                  GROUP BY COALESCE(s.plan,'mentoria')`, [w.start, w.end]),
      pool.query(`SELECT s.name, s.email, COALESCE(s.plan,'mentoria') AS plan, COUNT(*)::int AS n, SUM(u.cost_usd)::float AS cost
                  FROM usage_events u JOIN students s ON s.id=u.student_id WHERE u.created_at >= $1 AND u.created_at < $2
                  GROUP BY s.id ORDER BY cost DESC LIMIT 10`, [w.start, w.end]),
      pool.query(`SELECT COALESCE(channel,'web') AS channel, COUNT(*)::int AS n, COALESCE(SUM(cost_usd),0)::float AS cost
                  FROM usage_events WHERE created_at >= $1 AND created_at < $2 GROUP BY COALESCE(channel,'web')`, [w.start, w.end])
    ]);
    const t = tot.rows[0];
    res.json({
      dbEnabled: true, usdBrl, monthStart: w.start, monthEnd: w.end,
      totals: { questions: t.q, exams: t.e, costUsd: t.cost, avgQuestionUsd: t.avg_q, avgExamUsd: t.avg_e },
      byPlan: byPlan.rows, topStudents: top.rows, byChannel: byChannel.rows
    });
  } catch (e) { console.error(e); res.status(500).json({ error: 'billing' }); }
});

app.post('/api/admin/students', requireAdmin, async (req, res) => {
  const { name, email, phone, plan } = req.body;
  if (!name || !email) return res.status(400).json({ error: 'name e email são obrigatórios' });
  if (!email.includes('@')) return res.status(400).json({ error: 'E-mail inválido.' });
  try {
    await inviteStudent(name, email, phone);
    if (useDb && PLAN_KEYS.includes(plan)) await pool.query('UPDATE students SET plan=$1 WHERE email=$2', [plan, email.trim().toLowerCase()]);
    res.json(await studentsWithUsage());
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/admin/students/:id/phone', requireAdmin, async (req, res) => {
  const { phone } = req.body;
  const phoneNorm = phone ? normalizePhone(phone) : null;
  if (useDb) {
    await pool.query('UPDATE students SET phone=$1 WHERE id=$2', [phoneNorm, req.params.id]);
  } else {
    const students = loadStudentsFile();
    const student = students.find(s => s.id === req.params.id);
    if (student) { student.phone = phoneNorm; saveStudentsFile(students); }
  }
  res.json(await studentsWithUsage());
});

app.post('/api/admin/students/:id/reset', requireAdmin, async (req, res) => {
  try {
    await resetStudentPassword(req.params.id);
    res.json(await studentsWithUsage());
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/admin/students/:id', requireAdmin, async (req, res) => {
  await deleteStudent(req.params.id);
  res.json(await studentsWithUsage());
});

// ---------- WhatsApp ----------

// Etapa que costuma faltar mesmo com o webhook verificado: inscrever o APP para
// receber eventos da conta específica do WhatsApp Business (WABA). Sem isso, mensagens
// reais não chegam, mesmo com a URL do webhook certinha. Acesse uma vez pelo navegador
// (pede a senha da mentora) para resolver.
app.get('/api/admin/whatsapp/subscribe', requireAdmin, async (req, res) => {
  const wabaId = process.env.WHATSAPP_BUSINESS_ACCOUNT_ID;
  if (!wabaId) {
    return res.status(400).json({ error: 'Defina a variável WHATSAPP_BUSINESS_ACCOUNT_ID no Render (é o "WhatsApp Business Account ID" que aparece no painel da Meta).' });
  }
  try {
    const r = await fetch(`https://graph.facebook.com/v20.0/${wabaId}/subscribed_apps`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` }
    });
    const data = await r.json();
    res.json({ ok: r.ok, resultadoDaMeta: data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === VERIFY_TOKEN) return res.status(200).send(challenge);
  return res.sendStatus(403);
});

async function sendWhatsAppMessage(to, body) {
  const res = await fetch(`https://graph.facebook.com/v20.0/${PHONE_NUMBER_ID}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${WHATSAPP_TOKEN}` },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, text: { body } })
  });
  const data = await res.json();
  if (!res.ok) {
    console.error('[WEBHOOK] Erro ao ENVIAR mensagem pela API do WhatsApp:', JSON.stringify(data));
  } else {
    console.log('[WEBHOOK] Mensagem enviada com sucesso para', to);
  }
}

// Baixa uma mídia (foto/documento) enviada pelo aluno no WhatsApp. A API do WhatsApp
// funciona em duas etapas: primeiro pega a URL temporária do arquivo, depois baixa o
// conteúdo binário de fato — as duas etapas exigem o token de acesso.
async function downloadWhatsAppMedia(mediaId) {
  const metaRes = await fetch(`https://graph.facebook.com/v20.0/${mediaId}`, {
    headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` }
  });
  const meta = await metaRes.json();
  if (!meta.url) throw new Error('Não foi possível obter a URL da mídia do WhatsApp.');
  const fileRes = await fetch(meta.url, { headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` } });
  const buffer = Buffer.from(await fileRes.arrayBuffer());
  return { buffer, mimeType: meta.mime_type || '' };
}

// Extrai texto de um PDF recebido pelo WhatsApp (server-side, sem depender do navegador).
async function extractPdfTextServerSide(buffer) {
  try {
    const pdfParse = require('pdf-parse');
    const data = await pdfParse(buffer);
    return (data.text || '').trim();
  } catch (err) {
    console.error('Erro ao extrair texto do PDF (WhatsApp):', err.message);
    return '';
  }
}

// Adapta a formatação markdown (pensada para o app web) ao estilo simples do WhatsApp:
// **negrito** -> *negrito* (WhatsApp usa um asterisco só), remove cerquilhas de título, etc.
function toWhatsAppFormatting(text) {
  return text
    .replace(/\*\*(.+?)\*\*/g, '*$1*')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const whatsappSessions = new Map(); // telefone -> { history: [] }

app.post('/webhook', async (req, res) => {
  res.sendStatus(200);
  try {
    const message = req.body.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
    console.log('[WEBHOOK] payload recebido:', JSON.stringify(req.body).slice(0, 1500));
    if (!message) { console.log('[WEBHOOK] nenhuma mensagem encontrada no payload (pode ser um evento de status, ex: "entregue").'); return; }
    console.log(`[WEBHOOK] mensagem de ${message.from}, tipo: ${message.type}`);

    const student = await getStudentByPhone(message.from);
    console.log('[WEBHOOK] aluno encontrado para esse telefone?', student ? `sim (${student.name})` : 'não');
    if (!student) {
      await sendWhatsAppMessage(message.from,
        'Este número não está cadastrado no programa de mentoria. Peça para a mentora liberar seu acesso e tente novamente.');
      return;
    }

    const waAccess = await access.accessState(student.id);
    if (waAccess.status) { await sendWhatsAppMessage(message.from, 'Seu acesso ainda não foi liberado. Abra o aplicativo para acompanhar a análise do seu cadastro.'); return; }

    // Plano: o WhatsApp só está disponível nos planos que o incluem.
    const waInfo = await getUsageInfo(student.id);
    if (waInfo && !waInfo.limits.whatsapp) {
      await sendWhatsAppMessage(message.from, `O WhatsApp faz parte do plano Assinante ou Mentoria. Seu plano atual é ${waInfo.planLabel}.` + (waInfo.upgradeUrl ? ` Conheça: ${waInfo.upgradeUrl}` : ' Você continua podendo usar o app pela web.'));
      return;
    }

    let question = null;
    let images = [];
    let examTexts = [];

    if (message.type === 'text') {
      question = message.text.body;
    } else if (message.type === 'image') {
      const { buffer, mimeType } = await downloadWhatsAppMedia(message.image.id);
      images.push({ mediaType: mimeType || 'image/jpeg', data: buffer.toString('base64') });
      question = message.image.caption || 'Interprete a imagem do exame anexada.';
    } else if (message.type === 'document') {
      const { buffer, mimeType } = await downloadWhatsAppMedia(message.document.id);
      if (mimeType === 'application/pdf') {
        const text = await extractPdfTextServerSide(buffer);
        if (text.length < 30) {
          await sendWhatsAppMessage(message.from, 'Não consegui ler texto desse PDF (pode ser um documento escaneado). Tente enviar como foto (imagem) em vez de PDF.');
          return;
        }
        examTexts.push(text);
        question = message.document.caption || 'Interprete o exame anexado.';
      } else {
        await sendWhatsAppMessage(message.from, 'Por enquanto só consigo ler fotos e arquivos PDF de exame — esse formato de arquivo não é suportado.');
        return;
      }
    } else {
      return; // outros tipos (áudio, figurinha, etc.) são ignorados por ora
    }

    const waIsExam = images.length > 0 || examTexts.length > 0;
    const waQuota = await checkQuota(student.id, waIsExam);
    if (!waQuota.ok) {
      await sendWhatsAppMessage(message.from, waQuota.message + (waQuota.upgradeUrl ? ` Para continuar agora: ${waQuota.upgradeUrl}` : ''));
      return;
    }
    const docs = await loadDocs();
    const topChunks = await retrieveContext(question, docs, waQuota.info && waQuota.info.limits.chunks ? waQuota.info.limits.chunks : 5);
    const dosesWa = await dosesRelevantes(question, assuntosDoTexto(question));
    const contextBlock = [montarContexto(topChunks), montarBlocoDoses(dosesWa)].filter(Boolean).join('\n\n---\n\n');
    if (!whatsappSessions.has(message.from)) whatsappSessions.set(message.from, { history: [] });
    const waSession = whatsappSessions.get(message.from);
    const waResult = await askClaude(waSession, question, contextBlock, { images, examTexts });
    if (waResult.tier !== 'erro') {
      await recordUsage(student.id, { isExam: waIsExam, useFreeHook: waQuota.useFreeHook, channel: 'whatsapp', tier: waResult.tier, usage: waResult.usage });
    }
    await sendWhatsAppMessage(message.from, toWhatsAppFormatting(waResult.answer));
  } catch (err) {
    console.error('Erro ao processar mensagem do WhatsApp:', err);
  }
});

initDb()
  .then(() => {
    app.listen(PORT, () => console.log(`Servidor rodando na porta ${PORT} (banco de dados: ${useDb ? 'Postgres' : 'arquivo local'})`));
  })
  .catch(err => {
    console.error('Erro ao inicializar o banco de dados:', err);
    app.listen(PORT, () => console.log(`Servidor rodando na porta ${PORT} (aviso: banco de dados falhou ao iniciar)`));
  });
