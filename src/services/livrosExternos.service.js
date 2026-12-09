// Busca dados de um livro em APIs EXTERNAS a partir do ISBN.
// 1º tenta a Open Library (gratuita, sem chave);
// 2º tenta a Google Books (usa GOOGLE_BOOKS_API_KEY se existir no .env).
// Devolve sempre o mesmo formato, já no padrão da nossa API (camelCase).
// Usa o fetch nativo do Node 18+ (não precisa instalar axios).
const HttpError = require("../utils/httpError");

const TEMPO_LIMITE_MS = 8000;

// fetch com tempo limite: se a API externa travar, não travamos junto.
async function buscarJson(url) {
  const resposta = await fetch(url, {
    headers: { "User-Agent": "BookHub/1.0 (projeto de aula)" },
    signal: AbortSignal.timeout(TEMPO_LIMITE_MS),
  });
  if (resposta.status === 404) return null;
  if (!resposta.ok) {
    throw new Error(`API externa respondeu ${resposta.status}`);
  }
  return resposta.json();
}

function normalizarIsbn(isbn) {
  const limpo = String(isbn || "").replace(/[^0-9Xx]/g, "").toUpperCase();
  // ISBN-10: 9 dígitos + dígito verificador (0-9 ou X); ISBN-13: 13 dígitos.
  if (!/^(\d{9}[\dX]|\d{13})$/.test(limpo)) {
    throw new HttpError(400, "ISBN inválido: informe 10 ou 13 dígitos");
  }
  return limpo;
}

// A descrição da Open Library pode vir como texto ou como { value: "..." }.
function textoDe(valor) {
  if (!valor) return null;
  return typeof valor === "string" ? valor : valor.value || null;
}

// Corta textos da API externa no tamanho da coluna do banco
// (ex.: antologias com dezenas de autores estouram o VARCHAR(150)).
function cortar(texto, max) {
  if (!texto) return null;
  return texto.length > max ? `${texto.slice(0, max - 1)}…` : texto;
}

function anoDe(texto) {
  const ano = String(texto || "").match(/\d{4}/);
  return ano ? Number(ano[0]) : null;
}

async function buscarNaOpenLibrary(isbn) {
  // jscmd=data traz título, autores, editora, capa e páginas de uma vez.
  const dados = await buscarJson(
    `https://openlibrary.org/api/books?bibkeys=ISBN:${isbn}&format=json&jscmd=data`
  );
  const livro = dados && dados[`ISBN:${isbn}`];
  if (!livro) return null;

  // A sinopse fica na "obra" (work), não na edição: segunda chamada.
  let sinopse = null;
  let idExterno = null;
  let tituloObra = null;
  try {
    const edicao = await buscarJson(`https://openlibrary.org/isbn/${isbn}.json`);
    const chaveObra = edicao?.works?.[0]?.key; // ex.: "/works/OL1003040W"
    if (chaveObra) {
      idExterno = chaveObra.replace("/works/", "");
      const obra = await buscarJson(`https://openlibrary.org${chaveObra}.json`);
      sinopse = textoDe(obra?.description) || textoDe(edicao?.description);
      // O título da OBRA costuma ser mais confiável que o da edição
      // (a Open Library é editável por qualquer pessoa, como a Wikipédia).
      tituloObra = obra?.title || null;
    }
  } catch {
    // Sem sinopse não é motivo para falhar a importação.
  }

  return {
    fonte: "Open Library",
    idExterno: idExterno || (livro.key || "").replace("/books/", "") || null,
    titulo: cortar(tituloObra || livro.title, 200),
    autor: cortar((livro.authors || []).map((a) => a.name).join(", "), 150),
    isbn,
    capaUrl: livro.cover?.large || livro.cover?.medium || null,
    sinopse,
    anoPublicacao: anoDe(livro.publish_date),
    editora: cortar(livro.publishers?.[0]?.name, 150),
    paginas: livro.number_of_pages || null,
  };
}

async function buscarNoGoogleBooks(isbn) {
  const chave = process.env.GOOGLE_BOOKS_API_KEY ? `&key=${process.env.GOOGLE_BOOKS_API_KEY}` : "";
  const dados = await buscarJson(`https://www.googleapis.com/books/v1/volumes?q=isbn:${isbn}${chave}`);
  const volume = dados?.items?.[0];
  if (!volume) return null;

  const info = volume.volumeInfo || {};
  const capa = info.imageLinks?.thumbnail || info.imageLinks?.smallThumbnail || null;

  return {
    fonte: "Google Books",
    idExterno: volume.id,
    titulo: cortar(info.title, 200),
    autor: cortar((info.authors || []).join(", "), 150),
    isbn,
    // O Google devolve "http://": trocamos para https para o navegador não bloquear.
    capaUrl: capa ? capa.replace(/^http:/, "https:") : null,
    sinopse: info.description || null,
    anoPublicacao: anoDe(info.publishedDate),
    editora: cortar(info.publisher, 150),
    paginas: info.pageCount || null,
  };
}

// Consulta as APIs externas em ordem. 404 se nenhuma achar; 502 se todas falharem.
async function buscarPorIsbn(isbnInformado) {
  const isbn = normalizarIsbn(isbnInformado);
  const fontes = [buscarNaOpenLibrary, buscarNoGoogleBooks];
  let falhas = 0;

  for (const buscar of fontes) {
    try {
      const livro = await buscar(isbn);
      if (livro && livro.titulo) return livro;
    } catch (err) {
      falhas += 1;
      console.warn(`[livros-externos] ${buscar.name} falhou: ${err.message}`);
    }
  }

  if (falhas === fontes.length) {
    throw new HttpError(502, "Não foi possível consultar as APIs externas de livros");
  }
  throw new HttpError(404, "Nenhum livro encontrado para esse ISBN");
}

module.exports = { buscarPorIsbn, normalizarIsbn };
