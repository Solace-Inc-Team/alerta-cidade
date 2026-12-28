# AlertaCidade

Sistema de denúncias urbanas colaborativas: cidadãos registram problemas
(buraco, iluminação, semáforo, lixo, segurança) com foto ou vídeo e
localização; moderadores validam ou removem conteúdo; administradores
atualizam status e respondem oficialmente; um super admin gerencia contas
de equipe. Curtidas, comentários em thread e notificações permitem
acompanhar cada denúncia até a resolução.

## Estrutura do projeto

```
.
├── frontend/          # interface web (HTML/CSS/JS puros, sem build)
├── backend/           # API REST (Node.js + Express + PostgreSQL/Prisma)
└── docker-compose.yml # sobe banco + API + front estático com um comando
```

Cada pasta tem seu próprio README com detalhes (estrutura interna, como
rodar, decisões técnicas): [`frontend/README.md`](./frontend/README.md) e
[`backend/README.md`](./backend/README.md).

## Estado atual do projeto

**Front-end**: interface web integrada à API, com autenticação pelo Supabase,
confirmação de e-mail, os 4 papéis, denúncias com foto/vídeo (upload ou
câmera), comentários em thread, notificações e painel do superadmin. O
rascunho de denúncia é mantido localmente no navegador.

**Perfil do usuário**: a engrenagem na tela de perfil abre as opções para
alterar nome, foto e bio, atualizar a senha e solicitar a troca do e-mail.
A troca de e-mail só é concluída depois que o novo endereço é confirmado.

**Backend**: API Node.js/Express com PostgreSQL e Prisma, autenticação pelo
Supabase Auth e endpoints protegidos por papel. As migrações versionadas ficam
em `backend/prisma/migrations`.

**Configuração inicial**: o Compose exige senha do banco e segredo JWT em um
arquivo `.env`. O mapa usa OpenStreetMap e não exige chave de API. Ao aplicar
uma nova migração em produção, execute `npm run prisma:deploy` na pasta
`backend`, usando a `DATABASE_URL` do ambiente.

## Configurações do perfil

Na tela **Perfil**, selecione a engrenagem para editar as informações da
conta. A bio aceita até 280 caracteres. A foto também pode ser trocada pelo
seletor de arquivo ou pela câmera do dispositivo. O pedido de troca de e-mail
envia um link de confirmação; o endereço atual continua valendo até a
verificação do novo.

## Como rodar tudo com Docker

```bash
cp .env.example .env   # troque os valores de exemplo por segredos fortes
docker compose up --build
```

Isso sobe:

Para popular o banco com contas de teste:

```bash
docker compose exec backend npm run seed
```

## Como rodar cada parte separadamente (sem Docker)

O front-end estático pode ser servido separadamente, mas seus recursos de
conta e denúncias dependem da API configurada.

**Front-end** (não precisa de instalação):
```bash
npx serve frontend
```

**Backend** (precisa de um PostgreSQL rodando — veja `backend/README.md`):
```bash
cd backend
cp .env.example .env   # ajuste DATABASE_URL
npm install
npm run prisma:generate
npm run prisma:migrate
npm run seed
npm run dev
```

## Padrões seguidos

* Front-end separado por responsabilidades: `api.js`, `data.js`, `ui.js` e
  `camera.js`.
* Backend organizado em rotas, middlewares, controllers, services e config.
* PostgreSQL acessado pelo Prisma; alterações de schema usam migrações
  versionadas.
* Autorização por papel validada no backend; credenciais administrativas
  ficam somente no ambiente privado da API.
* Docker Compose para executar os serviços localmente.
