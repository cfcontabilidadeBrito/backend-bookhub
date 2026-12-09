// Regras de negócio e acesso ao banco para livros.
// Na API o recurso se chama "livros"; no banco, a tabela é "obras".
// Multi-tenant: toda query filtra por empresa_id (a empresa do token).
const { pool } = require("../config/db");
const HttpError = require("../utils/httpError");
const traduzirErroMysql = require("../utils/mysqlErrors");
const livrosExternos = require("./livrosExternos.service");

const MENSAGENS_ERRO = {
  referenciaInexistente: "Categoria informada não existe",
  emUso: "Não é possível apagar: o livro possui empréstimos registrados",
  duplicado: "Já existe um livro com esse idExterno",
  check: "Dados inválidos: título não pode ser vazio e estoque não pode ser negativo",
};

// SELECT base: renomeia as colunas (snake_case) para o formato da API (camelCase)
// e traz o nome da categoria PRINCIPAL com LEFT JOIN (livro sem categoria também aparece).
// As demais categorias (N:N) são anexadas depois por anexarCategorias().
const SELECT_LIVROS = `
  SELECT o.id, o.titulo, o.autor, o.id_externo AS idExterno,
         o.isbn, o.capa_url AS capaUrl, o.sinopse,
         o.ano_publicacao AS anoPublicacao, o.editora, o.paginas,
         o.categoria_id AS categoriaId, c.nome AS categoria, o.estoque
  FROM obras o
  LEFT JOIN categorias c ON c.id = o.categoria_id
  WHERE o.empresa_id = ?
`;

// Campos que podem ser alterados no PATCH: nome na API -> coluna no banco.
// Só montamos SQL com nomes de coluna desta lista (nunca com texto do usuário).
const CAMPOS_EDITAVEIS = {
  titulo: "titulo",
  autor: "autor",
  idExterno: "id_externo",
  isbn: "isbn",
  capaUrl: "capa_url",
  sinopse: "sinopse",
  anoPublicacao: "ano_publicacao",
  editora: "editora",
  paginas: "paginas",
  categoriaId: "categoria_id",
  estoque: "estoque",
};

function validarId(id) {
  if (!Number.isInteger(id) || id <= 0) {
    throw new HttpError(400, "id inválido");
  }
}

function textoOuNulo(dados, campo) {
  if (campo in dados && dados[campo] !== null && typeof dados[campo] !== "string") {
    throw new HttpError(400, `${campo} deve ser texto ou null`);
  }
}

function inteiroOuNulo(dados, campo) {
  if (campo in dados && dados[campo] !== null && (!Number.isInteger(dados[campo]) || dados[campo] <= 0)) {
    throw new HttpError(400, `${campo} deve ser um número inteiro positivo ou null`);
  }
}

function validarCampos(dados) {
  if ("titulo" in dados && (typeof dados.titulo !== "string" || dados.titulo.trim() === "")) {
    throw new HttpError(400, "O título é obrigatório");
  }
  if ("estoque" in dados && (!Number.isInteger(dados.estoque) || dados.estoque < 0)) {
    throw new HttpError(400, "O estoque deve ser um número inteiro maior ou igual a zero");
  }
  if ("categoriaId" in dados && dados.categoriaId !== null && !Number.isInteger(dados.categoriaId)) {
    throw new HttpError(400, "categoriaId deve ser um número inteiro ou null");
  }
  if (
    "categoriaIds" in dados &&
    (!Array.isArray(dados.categoriaIds) || !dados.categoriaIds.every((c) => Number.isInteger(c) && c > 0))
  ) {
    throw new HttpError(400, "categoriaIds deve ser uma lista de números inteiros");
  }
  ["autor", "idExterno", "isbn", "sinopse", "editora"].forEach((campo) => textoOuNulo(dados, campo));
  ["anoPublicacao", "paginas"].forEach((campo) => inteiroOuNulo(dados, campo));
  if ("capaUrl" in dados && dados.capaUrl !== null && !/^https?:\/\//.test(String(dados.capaUrl))) {
    throw new HttpError(400, "capaUrl deve ser uma URL http(s) ou null");
  }
}

// A chave estrangeira só garante que a categoria EXISTE; não garante que
// ela é da MESMA empresa. Essa regra de negócio fica aqui no service.
async function garantirCategoriasDaEmpresa(empresaId, categoriaIds) {
  const ids = [...new Set(categoriaIds.filter((id) => id !== null && id !== undefined))];
  if (ids.length === 0) return;

  const [linhas] = await pool.query(
    "SELECT id FROM categorias WHERE empresa_id = ? AND id IN (?)",
    [empresaId, ids]
  );
  if (linhas.length !== ids.length) {
    throw new HttpError(400, MENSAGENS_ERRO.referenciaInexistente);
  }
}

// Anexa a cada livro a lista "categorias: [{ id, nome }]" (relação N:N).
// Uma única query para todos os livros (evita o problema do "N+1").
// A categoria principal sempre vem primeiro na lista.
async function anexarCategorias(livros) {
  if (livros.length === 0) return livros;

  const [linhas] = await pool.query(
    `SELECT oc.obra_id AS obraId, c.id, c.nome
     FROM obra_categorias oc
     JOIN categorias c ON c.id = oc.categoria_id
     WHERE oc.obra_id IN (?)
     ORDER BY c.nome`,
    [livros.map((l) => l.id)]
  );

  for (const livro of livros) {
    const categorias = linhas
      .filter((linha) => linha.obraId === livro.id)
      .map(({ id, nome }) => ({ id, nome }));

    // Garante a principal na lista (ex.: livro antigo cadastrado só com categoriaId).
    if (livro.categoriaId && !categorias.some((c) => c.id === livro.categoriaId)) {
      categorias.push({ id: livro.categoriaId, nome: livro.categoria });
    }
    categorias.sort((a, b) => (a.id === livro.categoriaId ? -1 : b.id === livro.categoriaId ? 1 : 0));
    livro.categorias = categorias;
  }
  return livros;
}

// Regrava os vínculos obra x categorias (apaga os antigos e insere os novos).
async function salvarCategorias(conexao, obraId, categoriaIds) {
  await conexao.query("DELETE FROM obra_categorias WHERE obra_id = ?", [obraId]);
  const ids = [...new Set(categoriaIds.filter(Boolean))];
  if (ids.length > 0) {
    await conexao.query(
      "INSERT INTO obra_categorias (obra_id, categoria_id) VALUES ?",
      [ids.map((categoriaId) => [obraId, categoriaId])]
    );
  }
}

// GET /livros?categoriaId=1&autor=machado&q=duna
async function listar(empresaId, { categoriaId, autor, q }) {
  let sql = SELECT_LIVROS;
  const valores = [empresaId];

  // Os filtros são opcionais: só entram no WHERE se vierem na query string.
  if (categoriaId !== undefined && categoriaId !== "") {
    if (!Number.isInteger(Number(categoriaId))) {
      throw new HttpError(400, "categoriaId deve ser um número inteiro");
    }
    // A categoria pode ser a principal OU uma das categorias extras (N:N).
    sql += ` AND (o.categoria_id = ? OR EXISTS (
               SELECT 1 FROM obra_categorias oc WHERE oc.obra_id = o.id AND oc.categoria_id = ?))`;
    valores.push(Number(categoriaId), Number(categoriaId));
  }
  if (autor) {
    // O "%" vai no VALOR, não no SQL: a query continua parametrizada.
    sql += " AND o.autor LIKE ?";
    valores.push(`%${autor}%`);
  }
  if (q) {
    // Busca livre por título, autor ou ISBN.
    sql += " AND (o.titulo LIKE ? OR o.autor LIKE ? OR o.isbn LIKE ?)";
    valores.push(`%${q}%`, `%${q}%`, `%${q}%`);
  }
  sql += " ORDER BY o.titulo";

  const [linhas] = await pool.query(sql, valores);
  return anexarCategorias(linhas);
}

async function buscarPorId(empresaId, id) {
  validarId(id);
  const [linhas] = await pool.query(`${SELECT_LIVROS} AND o.id = ?`, [empresaId, id]);

  if (linhas.length === 0) {
    throw new HttpError(404, "Livro não encontrado");
  }
  const [livro] = await anexarCategorias(linhas);
  return livro;
}

// Guarda o ISBN sempre só com dígitos (ex.: "978-85-254-0679-8" -> "9788525406798"),
// para a busca e a checagem de duplicado do import funcionarem.
function normalizarIsbnDe(dados) {
  if (typeof dados.isbn === "string") {
    return { ...dados, isbn: dados.isbn.trim() === "" ? null : livrosExternos.normalizarIsbn(dados.isbn) };
  }
  return dados;
}

async function criar(empresaId, dadosRecebidos) {
  // No POST o título é obrigatório mesmo que não venha no body.
  validarCampos({ titulo: dadosRecebidos.titulo ?? "", ...dadosRecebidos });
  const dados = normalizarIsbnDe(dadosRecebidos);

  const {
    titulo,
    autor = null,
    idExterno = null,
    isbn = null,
    capaUrl = null,
    sinopse = null,
    anoPublicacao = null,
    editora = null,
    paginas = null,
    estoque = 0,
  } = dados;
  const categoriaIds = dados.categoriaIds || [];
  // Sem categoriaId no body, a primeira da lista vira a principal.
  const categoriaId = "categoriaId" in dados ? dados.categoriaId : categoriaIds[0] ?? null;
  await garantirCategoriasDaEmpresa(empresaId, [categoriaId, ...categoriaIds]);

  let novoId;
  const conexao = await pool.getConnection();
  try {
    await conexao.beginTransaction();
    const [resultado] = await conexao.query(
      `INSERT INTO obras
         (empresa_id, titulo, autor, id_externo, isbn, capa_url, sinopse,
          ano_publicacao, editora, paginas, categoria_id, estoque)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [empresaId, titulo.trim(), autor, idExterno, isbn, capaUrl, sinopse,
        anoPublicacao, editora, paginas, categoriaId, estoque]
    );
    await salvarCategorias(conexao, resultado.insertId, [categoriaId, ...categoriaIds]);
    await conexao.commit();
    novoId = resultado.insertId;
  } catch (err) {
    await conexao.rollback();
    throw traduzirErroMysql(err, MENSAGENS_ERRO);
  } finally {
    conexao.release();
  }

  // Lê de volta só depois de devolver a conexão ao pool.
  return buscarPorId(empresaId, novoId);
}

async function atualizar(empresaId, id, dadosRecebidos) {
  validarId(id);
  validarCampos(dadosRecebidos);
  const dados = normalizarIsbnDe(dadosRecebidos);
  await garantirCategoriasDaEmpresa(empresaId, [
    "categoriaId" in dados ? dados.categoriaId : null,
    ...(dados.categoriaIds || []),
  ]);

  // Monta "coluna = ?" só para os campos enviados e permitidos.
  const sets = [];
  const valores = [];
  for (const [campoApi, coluna] of Object.entries(CAMPOS_EDITAVEIS)) {
    if (campoApi in dados) {
      sets.push(`${coluna} = ?`);
      valores.push(campoApi === "titulo" ? dados.titulo.trim() : dados[campoApi]);
    }
  }

  if (sets.length === 0 && !("categoriaIds" in dados)) {
    throw new HttpError(400, "Nenhum campo válido para atualizar");
  }

  const conexao = await pool.getConnection();
  try {
    await conexao.beginTransaction();

    const [existe] = await conexao.query(
      "SELECT categoria_id AS categoriaId FROM obras WHERE id = ? AND empresa_id = ? FOR UPDATE",
      [id, empresaId]
    );
    if (existe.length === 0) {
      throw new HttpError(404, "Livro não encontrado");
    }

    if (sets.length > 0) {
      await conexao.query(
        `UPDATE obras SET ${sets.join(", ")} WHERE id = ? AND empresa_id = ?`,
        [...valores, id, empresaId]
      );
    }

    const principalAntiga = existe[0].categoriaId;
    const principal = "categoriaId" in dados ? dados.categoriaId : principalAntiga;
    if ("categoriaIds" in dados) {
      // categoriaIds substitui a lista inteira (a principal sempre fica nela).
      await salvarCategorias(conexao, id, [principal, ...dados.categoriaIds]);
    } else if ("categoriaId" in dados && principal !== principalAntiga) {
      // Trocou só a principal: a antiga sai da lista N:N e a nova entra.
      if (principalAntiga !== null) {
        await conexao.query("DELETE FROM obra_categorias WHERE obra_id = ? AND categoria_id = ?", [id, principalAntiga]);
      }
      if (principal !== null) {
        await conexao.query("INSERT IGNORE INTO obra_categorias (obra_id, categoria_id) VALUES (?, ?)", [id, principal]);
      }
    }

    await conexao.commit();
  } catch (err) {
    await conexao.rollback();
    throw traduzirErroMysql(err, MENSAGENS_ERRO);
  } finally {
    conexao.release();
  }

  return buscarPorId(empresaId, id);
}

async function remover(empresaId, id) {
  validarId(id);

  try {
    // Se houver empréstimos, a FK com ON DELETE RESTRICT bloqueia o DELETE
    // (erro 1451), que o traduzirErroMysql transforma em 409.
    // Os vínculos em obra_categorias somem sozinhos (ON DELETE CASCADE).
    const [resultado] = await pool.query(
      "DELETE FROM obras WHERE id = ? AND empresa_id = ?",
      [id, empresaId]
    );
    if (resultado.affectedRows === 0) {
      throw new HttpError(404, "Livro não encontrado");
    }
  } catch (err) {
    throw traduzirErroMysql(err, MENSAGENS_ERRO);
  }
}

// GET /livros/externo/:isbn - só consulta a API externa (não grava nada).
async function consultarExterno(isbn) {
  return livrosExternos.buscarPorIsbn(isbn);
}

// POST /livros/importar { isbn, estoque?, categoriaId?, categoriaIds? }
// Busca o livro na API externa e cadastra no acervo da empresa.
async function importarPorIsbn(empresaId, dados) {
  const isbn = livrosExternos.normalizarIsbn(dados.isbn);

  const [jaExiste] = await pool.query(
    "SELECT id FROM obras WHERE empresa_id = ? AND isbn = ?",
    [empresaId, isbn]
  );
  if (jaExiste.length > 0) {
    throw new HttpError(409, `Este ISBN já está no acervo (livro id ${jaExiste[0].id})`);
  }

  const externo = await livrosExternos.buscarPorIsbn(isbn);

  // Outro ISBN (outra edição) da MESMA obra já cadastrada também conta como repetido.
  if (externo.idExterno) {
    const [mesmaObra] = await pool.query(
      "SELECT id, titulo FROM obras WHERE empresa_id = ? AND id_externo = ?",
      [empresaId, externo.idExterno]
    );
    if (mesmaObra.length > 0) {
      throw new HttpError(409, `Esta obra já está no acervo: "${mesmaObra[0].titulo}" (livro id ${mesmaObra[0].id})`);
    }
  }
  const livro = await criar(empresaId, {
    titulo: externo.titulo,
    autor: externo.autor,
    idExterno: externo.idExterno,
    isbn: externo.isbn,
    capaUrl: externo.capaUrl,
    sinopse: externo.sinopse,
    anoPublicacao: externo.anoPublicacao,
    editora: externo.editora,
    paginas: externo.paginas,
    estoque: dados.estoque ?? 1,
    ...("categoriaId" in dados ? { categoriaId: dados.categoriaId } : {}),
    categoriaIds: dados.categoriaIds || [],
  });
  return { ...livro, fonte: externo.fonte };
}

module.exports = { listar, buscarPorId, criar, atualizar, remover, consultarExterno, importarPorIsbn };
