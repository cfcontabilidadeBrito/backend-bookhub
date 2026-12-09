// Monta a aplicação Express. Não sobe o servidor (isso é do server.js),
// o que facilita testar o app separadamente.
const express = require("express");
const cors = require("cors");
const logger = require("./middlewares/logger.middleware");
const errorHandler = require("./middlewares/errorHandler");
const routes = require("./routes");

const app = express();

// A ORDEM dos app.use importa: a requisição passa por eles de cima para baixo.

// 0. CORS (Cross-Origin Resource Sharing).
// O NAVEGADOR bloqueia respostas de uma origem diferente da página
// (ex.: front em localhost:3001 chamando a API em localhost:3000),
// a menos que a API responda com o header Access-Control-Allow-Origin.
// Liberamos só as origens listadas em CORS_ORIGINS (separadas por vírgula).
// Chamadas feitas servidor-a-servidor (Postman, Next no servidor) não passam por CORS.
const origensPermitidas = (process.env.CORS_ORIGINS || "http://localhost:3001")
  .split(",")
  .map((origem) => origem.trim());

app.use(
  cors({
    origin: origensPermitidas,
    methods: ["GET", "POST", "PATCH", "DELETE"],
    allowedHeaders: ["Content-Type", "Authorization"],
  })
);

// 1. Converte o corpo JSON da requisição em objeto (req.body).
app.use(express.json());

// 2. Loga método, url, status e tempo de cada requisição.
app.use(logger);

// 3. Rotas da API.
app.use(routes);

// 4. Nenhuma rota respondeu: 404.
app.use((req, res) => {
  res.status(404).json({ erro: "Rota não encontrada" });
});

// 5. Tratamento de erros: sempre por último.
app.use(errorHandler);

module.exports = app;
