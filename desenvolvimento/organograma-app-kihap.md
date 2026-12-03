# Organograma do App Kihap — Base para o App Hyo (Associação de Taekwondo)

Este documento mapeia a arquitetura completa do aplicativo mobile **Kihap** (`native/` — Expo SDK `~54.0.33`, Expo Router `~6.0.23`, React Native `0.81.5`, Firebase SDK `^12.12.1`) para servir como linha de base no planejamento do aplicativo da **Hyo**.

> [!NOTE]
> Use a versão interativa no navegador em [organograma-app-kihap.html](file:///Users/goedert/Documents/GITHUB/KIHAP/novokihap/desenvolvimento/organograma-app-kihap.html) (ou `http://localhost:9000/desenvolvimento/organograma-app-kihap.html`) para clicar em cada módulo, consultar rotas/coleções e marcar o que será aproveitado, adaptado ou descartado na **v1** do app da Hyo.

---

## 1. Organograma Geral do App Kihap

```mermaid
flowchart TD
    Root["App Kihap (app/_layout.tsx) - Auth + Cart + Theme + Push + OTA"]

    Root --> Auth["1. Núcleo e Acesso"]
    Root --> Tabs["2. Modo Aluno (Barra Inferior - 5 Abas)"]
    Root --> Sec["3. Módulos Complementares (Stack)"]
    Root --> Intra["4. Modo Gestão / Intranet Nativa (6 Abas)"]

    %% 1. Núcleo
    Auth --> Login["Login ((auth)/login)"]
    Auth --> FirstAccess["Primeiro Acesso / Código ((auth)/forgot-password)"]
    Auth --> SwitchProf["Perfis Familiares e Role Guard (AuthContext + intranetPermissions)"]

    %% 2. Abas Aluno
    Tabs --> Feed["Feed ((tabs)/index) - Banners + Stories + FeedCard"]
    Tabs --> Loja["Loja ((tabs)/store) - Vitrine + Banners"]
    Tabs --> Ofensivas["Ofensivas ((tabs)/notificacoes) - Streak + Copa + Cheers + Alertas"]
    Tabs --> Busca["Busca ((tabs)/busca) - Pessoas + Eventos + Conquistas"]
    Tabs --> Perfil["Perfil ((tabs)/perfil) - Cadastro + Emblemas + Assinatura"]

    %% 3. Subfluxos / Secundários
    Feed --> Chat["Chat 1-a-1 ((tabs)/chat -> chat/[id])"]
    Feed --> Cal["Calendário (calendario -> evento/[id])"]
    Feed --> Ativ["Minhas Atividades (atividades)"]
    Feed --> Littles["Programa Littles (littles)"]

    Loja --> ProdDet["Produto / Evento (store/[id]) - Locais + Sessões + SeatMapSelector"]
    ProdDet --> Cart["Carrinho (cart)"] --> Checkout["Checkout Pix/Cartão (checkout)"]
    Loja --> Pedidos["Meus Pedidos (pedidos)"]

    Busca --> PubProf["Perfil Público (user/[id])"]
    Busca --> Conex["Conexões/Seguidores (conexoes)"]
    Busca --> Tatame["Tatame Digital (tatame -> user/tatame/[id])"]

    Perfil --> Emblemas["Detalhe Emblema (emblema/[id])"]
    Perfil --> Assin["Assinatura (assinatura)"]
    Perfil --> Missoes["Missões e Quizzes (missoes)"]
    Perfil --> Coins["Clube Coins (clube-coins)"]
    Perfil --> Cursos["Cursos e Player ((tabs)/cursos -> player)"]

    %% 4. Intranet Nativa
    Intra --> ModeBar["IntranetModeBar + UnitFilterStrip (Alternância Aluno / Gestão)"]
    Intra --> IGrade["Grade e Chamada (intranet-grade)"]
    Intra --> IAlunos["Alunos (intranet-alunos -> intranet/aluno/[id])"]
    Intra --> ITatame["Tatame e Aulas (intranet-tatame)"]
    Intra --> ICRM["CRM / Leads (intranet-crm)"]
    Intra --> IStore["Vendas e Pedidos (intranet-store)"]
    Intra --> IAnalise["Análise e KPIs (intranet-analise)"]
```

---

## 2. Fluxos Críticos: Eventos/Assentos e Alternância de Modo

```mermaid
flowchart LR
    U["Usuário Autenticado"] --> CheckRole{"hasIntranetAccess(userData)?"}
    CheckRole -- "Não" --> ModeStudent["Modo Aluno Fixo (5 Abas)"]
    CheckRole -- "Sim (Admin, Instrutor, Staff)" --> Switch["IntranetModeBar: Aluno <-> Gestão"]
    Switch -- "appMode = student" --> ModeStudent
    Switch -- "appMode = intranet" --> PermFilter["Filtro canAccessIntranetModule(allowedPages / roles)"]
    PermFilter --> ModeIntra["Abas Gestão Permitidas + Filtro de Unidade"]

    ModeStudent --> Ev["Produto / Evento (store/[id])"]
    Ev --> City["Selecionar Local/Cidade + Modalidade (Inscrição vs Cadeira Extra)"]
    City --> SeatLock["SeatMapSelector -> POST lockSeats (15 min)"]
    SeatLock --> AddCart["CartContext (cart)"]
    AddCart --> Pay["checkout -> createCartCheckoutSession / processCartFreePurchase"]
```

---

## 3. Inventário Técnico do App Atual (`native/`)

### 3.1 Núcleo, Auth & Navegação
| Módulo | Arquivos (`native/`) | Coleções Firestore | Cloud Functions |
| :--- | :--- | :--- | :--- |
| Root Shell, Push & OTA | `app/_layout.tsx`, `src/services/notifications.ts`, `src/services/analytics.ts` | `notifications`, `pushDispatches` | `trackPushEngagement` |
| Login & Recuperação | `app/(auth)/login.tsx`, `app/(auth)/forgot-password.tsx` | `users` | `sendAccessVerificationCode`, `verifyAccessCode`, `completeAccessWithCode` |
| AuthContext & Perfis | `src/context/AuthContext.tsx`, `src/context/CartContext.tsx` | `users` | `getSwitchProfileToken` |
| Permissões & Unidades | `src/utils/intranetPermissions.ts`, `src/components/IntranetModeBar.tsx`, `src/components/UnitFilterStrip.tsx` | `users` | — |

### 3.2 Modo Aluno (5 Abas + Telas Stack)
| Módulo | Telas (`native/app/`) | Coleções Firestore | Cloud Functions |
| :--- | :--- | :--- | :--- |
| **Aba Feed** | `(tabs)/index.tsx` + `BannerCarousel`, `StoriesBar`, `FeedCard` | `banners`, `feed` | — |
| **Aba Loja & Eventos** | `(tabs)/store.tsx`, `store/[id].tsx`, `cart.tsx`, `checkout.tsx`, `pedidos.tsx` | `banners`, `products`, `productSeatReservations`, `coupons`, `settings`, `inscricoesFaixaPreta`, `users` | `lockSeats`, `releaseSeats`, `getSeatsStatus`, `createCartCheckoutSession`, `processCartFreePurchase`, `getPublicEvoUnits` |
| **Aba Ofensivas** | `(tabs)/notificacoes.tsx` | `streak_duos`, `copa_unidades_snapshots`, `workout_feedback`, `kihap_cheers`, `notifications`, `physicalTests`, `badges`, `classInstances`, `classTemplates` | `getCopaUnidades`, `manageStreakDuo`, `sendKihapCheer`, `submitWorkoutFeedback` |
| **Aba Busca & Social** | `(tabs)/busca.tsx`, `(tabs)/chat.tsx`, `chat/[id].tsx`, `user/[id].tsx`, `conexoes.tsx` | `users`, `achievements_feed`, `follows`, `chats`, `events`, `products`, `tatame_conteudos`, `copa_unidades_snapshots` | `getCopaUnidades` |
| **Aba Perfil** | `(tabs)/perfil.tsx`, `emblema/[id].tsx`, `assinatura.tsx` | `users`, `badges`, `follows` | `updateMemberData` |
| **Calendário & Eventos** | `calendario.tsx`, `evento/[id].tsx` | `events`, `inscricoesFaixaPreta` | — |
| **Tatame & Cursos** | `tatame.tsx`, `user/tatame/[id].tsx`, `(tabs)/cursos.tsx`, `player.tsx` | `tatame_conteudos`, `courses`, `cursos` | — |
| **Atividades & Littles** | `atividades.tsx`, `littles.tsx` | `classInstances`, `classTemplates`, `users` | `claimMissionReward` |
| **Gamificação** | `missoes.tsx`, `clube-coins.tsx` | `weekly_quizzes`, `quiz_attempts`, `mission_claims`, `coin_rewards`, `coin_redemptions`, `kihapcoin_transactions` | `claimMissionReward`, `redeemCoinReward` |

### 3.3 Modo Gestão / Intranet Nativa (`appMode === 'intranet'`)
| Aba / Tela | Arquivos (`native/app/`) | Coleções Firestore | Cloud Functions |
| :--- | :--- | :--- | :--- |
| **Grade e Chamada** | `(tabs)/intranet-grade.tsx` | `classInstances`, `classTemplates` | — |
| **Alunos & Ficha** | `(tabs)/intranet-alunos.tsx`, `intranet/aluno/[id].tsx` | `users`, `evo_students`, `badges`, `courses`, `physicalTests`, `tatame_conteudos` | `listAllMembers`, `getMemberDetails`, `updateLocalStudent`, `updateStudentBadges`, `updateStudentPermissions` |
| **Tatame & Aulas** | `(tabs)/intranet-tatame.tsx` | `plans`, `tatame_conteudos` | — |
| **CRM / Leads** | `(tabs)/intranet-crm.tsx` | `leads`, `prospects` | — |
| **Vendas & Pedidos** | `(tabs)/intranet-store.tsx` | `inscricoesFaixaPreta` | — |
| **Análise & KPIs** | `(tabs)/intranet-analise.tsx` | `classInstances`, `inscricoesFaixaPreta`, `evo_sync_status` | — |

---

## 4. Tabela De-Para Inicial: Kihap → App da Hyo (Associação de Taekwondo)

| Conceito no App Kihap | Equivalente Sugerido na Hyo | Ação na v1 |
| :--- | :--- | :--- |
| **Unidades (`KIHAP_UNITS`)** | **Academias Filiadas** (dinâmicas via coleção `academias` / `clubs`) | **Adaptar** — remover lista fixa e carregar academias cadastradas |
| **Alunos (`users`)** | **Atletas Filiados / Mestres / Responsáveis** | **Adaptar** — incluir `hyoRegistrationId`, academia de origem, categoria/peso/idade e histórico de faixa/Dan |
| **Aba Perfil (`perfil.tsx`)** | **Carteirinha Digital Oficial Hyo** | **Adaptar** — QR Code de validação de anuidade/filiação ativa + histórico oficial de graduações |
| **Loja + `SeatMapSelector` (`store/[id].tsx`)** | **Anuidade Hyo, Campeonatos, Exames de Dan, Seminários e Materiais Oficiais** | **Adaptar** — inscrições em campeonato por categoria (Poomsae / Kyorugui / Faixa / Peso) + ingressos/cadeiras de arquibancada |
| **Aba Feed + Calendário** | **Comunicados Oficiais & Calendário Anual da Associação** | **Aproveitar** |
| **Tatame & Cursos (`tatame`, `cursos`)** | **Padrões Oficiais (Poomsae, Arbitragem, Formação de Mestres)** | **Adaptar** |
| **Copa das Unidades (`getCopaUnidades`)** | **Ranking de Pontuação das Academias Filiadas em Campeonatos** | **Adaptar (ou Fase 2)** |
| **Intranet: `intranet-alunos` + `intranet-store` + `intranet-analise`** | **Portal do Mestre / Academia Filiada + Painel da Diretoria Hyo** | **Adaptar** — Mestre inscreve e gerencia atletas da própria academia; Diretoria aprova filiações, exames e acompanha campeonatos |
| **Littles / Grade / Chamada Diária / Clube Coins / Streaks** | **Operação interna de escola / gamificação diária** | **Descartar na v1** — cada academia cuida da sua chamada diária; Hyo foca em filiação, campeonatos e padronização técnica |
