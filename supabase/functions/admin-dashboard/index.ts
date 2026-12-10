import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
const uuid = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const states = new Set("AC AL AP AM BA CE DF ES GO MA MT MS MG PA PB PR PE PI RJ RN RS RO RR SC SP SE TO".split(" "));
const categories = new Set(["Carro","Moto","Caminhão","Utilitário","Máquinas e equipamentos","Embarcações","Imóvel para venda","Imóvel para aluguel","Roupas e acessórios","Objetos e diversos","Móveis e decoração","Eletrônicos","Casa e construção","Agro e pecuária","Esportes e lazer"]);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ error: "Método não permitido." }, 405);
  try {
    const url = Deno.env.get("SUPABASE_URL")!;
    const anon = (() => {
      const raw = Deno.env.get("SUPABASE_PUBLISHABLE_KEYS");
      if (raw) { const parsed = JSON.parse(raw); if (parsed.default) return parsed.default as string; }
      const fallback = Deno.env.get("SUPABASE_ANON_KEY");
      if (fallback) return fallback;
      throw new Error("Chave pública Supabase não disponível.");
    })();
    const service = (() => {
      const raw = Deno.env.get("SUPABASE_SECRET_KEYS");
      if (raw) { const parsed = JSON.parse(raw); if (parsed.default) return parsed.default as string; }
      const fallback = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
      if (fallback) return fallback;
      throw new Error("Chave privada Supabase não disponível.");
    })();
    const authorization = req.headers.get("Authorization");
    if (!authorization) return reply({ error: "Faça login." }, 401);
    const userClient = createClient(url, anon, { global: { headers: { Authorization: authorization } } });
    const { data: authData, error: authError } = await userClient.auth.getUser();
    if (authError || !authData.user) return reply({ error: "Sessão inválida." }, 401);
    const admin = createClient(url, service);
    const userId = authData.user.id;
    const { data: profile, error: profileError } = await admin.from("perfis").select("papel").eq("id", userId).maybeSingle();
    if (profileError) throw profileError;
    const isAdmin = profile?.papel === "admin";
    const body = await req.json().catch(() => ({}));
    // Proteção explícita: nenhum agente ou endpoint automático pode bloquear contas.
    const forbiddenAccountControlActions = new Set(["block_user", "unblock_user", "suspend_user", "ban_user", "restrict_user"]);
    if (forbiddenAccountControlActions.has(String(body?.action ?? ""))) {
      return reply({ error: "Bloqueio e desbloqueio de contas não podem ser executados por robôs ou por este serviço." }, 403);
    }

    if (body?.action === "bulk_create_listings") {
      const { data: partner, error: partnerError } = await admin.from("partner_accounts")
        .select("user_id,business_name,status").eq("user_id", userId).maybeSingle();
      if (partnerError) throw partnerError;
      if (!isAdmin && (!partner || partner.status !== "ativo")) return reply({ error: "Somente parceiros aprovados podem cadastrar anúncios em lote." }, 403);
      const input = body.listings;
      if (!Array.isArray(input) || input.length < 1 || input.length > 20) return reply({ error: "Envie de 1 a 20 anúncios por lote." }, 400);
      const rows = [];
      for (let i = 0; i < input.length; i++) {
        const item = input[i] || {};
        const titulo = String(item.titulo ?? "").trim();
        const categoria = String(item.categoria ?? "").trim();
        const marca = String(item.marca ?? "").trim();
        const modelo = String(item.modelo ?? "").trim();
        const preco = Number(item.preco);
        const cidade = String(item.cidade ?? "").trim();
        const estado = String(item.estado ?? "").trim().toUpperCase();
        const descricao = String(item.descricao ?? "").trim();
        const fotos = Array.isArray(item.fotos) ? item.fotos.map((x: unknown) => String(x).trim()).filter(Boolean) : [];
        const ano = item.ano === null || item.ano === "" || item.ano === undefined ? null : Number(item.ano);
        if (!titulo || !categories.has(categoria) || !marca || !modelo || !Number.isFinite(preco) || preco <= 0 || !cidade || !states.has(estado)) {
          return reply({ error: "Linha " + (i + 1) + ": informe título, uma categoria válida do Giro Fácil, marca, modelo, preço válido, cidade e UF válida." }, 400);
        }
        if (ano !== null && (!Number.isInteger(ano) || ano < 1900 || ano > new Date().getFullYear() + 1)) return reply({ error: "Linha " + (i + 1) + ": ano inválido." }, 400);
        if (fotos.length < 1 || fotos.some((photo: string) => { try { return new URL(photo).protocol !== "https:"; } catch { return true; } })) {
          return reply({ error: "Linha " + (i + 1) + ": inclua pelo menos uma foto real com endereço HTTPS." }, 400);
        }
        rows.push({ usuario_id: userId, titulo, categoria, marca, modelo, ano, preco, cidade, estado, descricao: descricao || null, fotos, status: "pendente", pagamento_status: "nao_pago" });
      }
      const { data, error } = await admin.from("anuncios").insert(rows).select("id,status");
      if (error) throw error;
      return reply({ success: true, count: data?.length || 0, listings: data || [], message: "Anúncios recebidos e enviados para revisão. Nenhum foi publicado ou marcado como pago." });
    }

    if (!isAdmin) return reply({ error: "Acesso restrito ao administrador." }, 403);

    if (body?.action === "admin_support_inbox") {
      const { data: conversations, error: conversationError } = await admin.from("conversas")
        .select("id,anuncio_id,comprador_id,vendedor_id,ultima_mensagem_em,anuncios(titulo)")
        .order("ultima_mensagem_em", { ascending: false }).limit(100);
      if (conversationError) throw conversationError;
      const participantIds = [...new Set((conversations || []).flatMap((row: any) => [row.comprador_id, row.vendedor_id]).filter(Boolean))];
      const { data: profiles, error: profileListError } = participantIds.length
        ? await admin.from("perfis").select("id,nome").in("id", participantIds)
        : { data: [], error: null };
      if (profileListError) throw profileListError;
      const names = new Map((profiles || []).map((p: any) => [p.id, p.nome]));
      const ids = (conversations || []).map((row: any) => row.id);
      const { data: messages, error: messageError } = ids.length
        ? await admin.from("mensagens").select("id,conversa_id,remetente_id,conteudo,criada_em,lida_em,entregue_em").in("conversa_id", ids).order("criada_em", { ascending: false }).limit(1000)
        : { data: [], error: null };
      if (messageError) throw messageError;
      const latest = new Map();
      for (const message of messages || []) if (!latest.has(message.conversa_id)) latest.set(message.conversa_id, message);
      return reply({ success: true, conversations: (conversations || []).map((row: any) => ({
        id: row.id, adTitle: row.anuncios?.titulo || "Anúncio", buyerId: row.comprador_id, sellerId: row.vendedor_id,
        buyerName: names.get(row.comprador_id) || "Comprador", sellerName: names.get(row.vendedor_id) || "Vendedor",
        lastMessage: latest.get(row.id)?.conteudo || "Sem mensagens", lastMessageAt: latest.get(row.id)?.criada_em || row.ultima_mensagem_em,
        unread: (messages || []).filter((m: any) => m.conversa_id === row.id && m.remetente_id !== userId && !m.lida_em).length,
      })), messages: (messages || []).reverse() });
    }

    if (body?.action === "admin_support_thread") {
      const conversationId = String(body.conversationId ?? "");
      if (!uuid(conversationId)) return reply({ error: "Conversa inválida." }, 400);
      const { data: conversation, error: convError } = await admin.from("conversas").select("id").eq("id", conversationId).maybeSingle();
      if (convError) throw convError;
      if (!conversation) return reply({ error: "Conversa não encontrada." }, 404);
      const readAt = new Date().toISOString();
      const { error: receiptError } = await admin.from("mensagens").update({ entregue_em: readAt, lida_em: readAt })
        .eq("conversa_id", conversationId).neq("remetente_id", userId).is("lida_em", null);
      if (receiptError) throw receiptError;
      const { data, error } = await admin.from("mensagens").select("id,conversa_id,remetente_id,conteudo,criada_em,lida_em,entregue_em")
        .eq("conversa_id", conversationId).order("criada_em", { ascending: true }).limit(300);
      if (error) throw error;
      return reply({ success: true, messages: data || [] });
    }

    if (body?.action === "admin_support_reply") {
      const conversationId = String(body.conversationId ?? "");
      const content = String(body.content ?? "").trim();
      if (!uuid(conversationId) || content.length < 1 || content.length > 4000) return reply({ error: "Informe uma conversa válida e uma mensagem de até 4.000 caracteres." }, 400);
      const { data: conversation, error: convError } = await admin.from("conversas").select("id").eq("id", conversationId).maybeSingle();
      if (convError) throw convError;
      if (!conversation) return reply({ error: "Conversa não encontrada." }, 404);
      const { data, error } = await admin.from("mensagens").insert({ conversa_id: conversationId, remetente_id: userId, conteudo: content })
        .select("id,conversa_id,remetente_id,conteudo,criada_em").single();
      if (error) throw error;
      return reply({ success: true, message: data });
    }

    if (body?.action === "get_platform_settings") {
      const { data, error } = await admin.from("platform_settings").select("setting_key,setting_value,description,updated_at").order("setting_key");
      if (error) throw error;
      return reply({ success: true, settings: data || [] });
    }

    if (body?.action === "update_platform_setting") {
      const key = String(body.key ?? "");
      const allowed = new Set(["support_chat_enabled","new_registrations_enabled","public_notice"]);
      if (!allowed.has(key)) return reply({ error: "Configuração não permitida." }, 400);
      const value = body.value;
      if (key === "public_notice" && (typeof value !== "string" || value.length > 500)) return reply({ error: "O aviso público deve ter até 500 caracteres." }, 400);
      if (key !== "public_notice" && typeof value !== "boolean") return reply({ error: "Valor de configuração inválido." }, 400);
      const { data, error } = await admin.from("platform_settings").upsert({
        setting_key: key, setting_value: value, updated_at: new Date().toISOString(), updated_by: userId,
        description: key === "support_chat_enabled" ? "Habilita o atendimento por chat dentro da plataforma" : key === "new_registrations_enabled" ? "Permite novos cadastros de usuários" : "Aviso público exibido no site",
      }, { onConflict: "setting_key" }).select("setting_key,setting_value,updated_at").single();
      if (error) throw error;
      return reply({ success: true, setting: data });
    }

    if (body?.action === "list_users") {
      const { data, error, count } = await admin.from("perfis")
        .select("id,nome,telefone,cidade,estado,papel,plano_status,criado_em", { count: "exact" })
        .order("criado_em", { ascending: false }).limit(200);
      if (error) throw error;
      return reply({ success: true, total: count || 0, users: data || [] });
    }


    if (body?.action === "owner_analytics") {
      // Reinicia a medição confiável: eventos anteriores a esta versão podem incluir testes e recarregamentos.
      const measurementStartedAt = "2026-12-10T01:05:30.726Z";
      const since = new Date(Math.max(Date.now() - 30 * 24 * 60 * 60 * 1000, Date.parse(measurementStartedAt))).toISOString();
      const [listingEvents, acquisitionEvents, profilesResult, adminProfilesResult, listingsResult, authUsersResult] = await Promise.all([
        admin.from("listing_events").select("event_type,listing_id,visitor_key,created_at").gte("created_at", since).order("created_at", { ascending: false }).limit(10000),
        admin.from("acquisition_events").select("event_name,region_state,source,created_at,session_key,user_id").gte("created_at", since).order("created_at", { ascending: false }).limit(10000),
        admin.from("perfis").select("id,papel,criado_em").neq("papel", "admin").limit(10000),
        admin.from("perfis").select("id").eq("papel", "admin").limit(1000),
        admin.from("anuncios").select("id,usuario_id,criado_em,created_at").limit(10000),
        admin.auth.admin.listUsers({ page: 1, perPage: 1000 }),
      ]);
      if (listingEvents.error || acquisitionEvents.error || profilesResult.error || adminProfilesResult.error || listingsResult.error || authUsersResult.error) {
        return reply({ error: "Não foi possível carregar os indicadores reais agora." }, 503);
      }
      const confirmedUserIds = new Set((authUsersResult.data?.users || [])
        .filter((user: any) => !!(user.email_confirmed_at || user.phone_confirmed_at))
        .map((user: any) => user.id));
      const confirmedProfiles = (profilesResult.data || []).filter((profile: any) => confirmedUserIds.has(profile.id));
      const adminIds = new Set((adminProfilesResult.data || []).map((profile: any) => profile.id));
      const realAcquisitionEvents = (acquisitionEvents.data || []).filter((row: any) => !row.user_id || !adminIds.has(row.user_id));
      const uniqueSessions = (rows: any[]) => new Set(rows.map((row: any) => row.session_key).filter(Boolean)).size;
      const listingCounts = (listingEvents.data || []).reduce((acc: Record<string, number>, row: any) => {
        acc[row.event_type] = (acc[row.event_type] || 0) + 1;
        return acc;
      }, {});
      const acquisitionByEvent = (realAcquisitionEvents || []).reduce((acc: Record<string, number>, row: any) => {
        if (row.event_name === "page_view") acc.page_view = uniqueSessions(realAcquisitionEvents.filter((item: any) => item.event_name === "page_view"));
        else acc[row.event_name] = (acc[row.event_name] || 0) + 1;
        return acc;
      }, {});
      const dailySessions = new Map<string, Set<string>>();
      const stateSessions = new Map<string, Set<string>>();
      const sourceSessions = new Map<string, Set<string>>();
      for (const row of realAcquisitionEvents) {
        if (row.event_name !== "page_view" || !row.session_key) continue;
        const day = String(row.created_at || "").slice(0, 10);
        const state = String(row.region_state || "").trim().toUpperCase();
        const source = String(row.source || "não informado");
        if (!dailySessions.has(day)) dailySessions.set(day, new Set());
        dailySessions.get(day)!.add(row.session_key);
        if (state) {
          if (!stateSessions.has(state)) stateSessions.set(state, new Set());
          stateSessions.get(state)!.add(row.session_key);
        }
        if (!sourceSessions.has(source)) sourceSessions.set(source, new Set());
        sourceSessions.get(source)!.add(row.session_key);
      }
      const listingTotals = new Map<string, number>();
      for (const row of listingEvents.data || []) {
        if (row.listing_id) listingTotals.set(row.listing_id, (listingTotals.get(row.listing_id) || 0) + 1);
      }
      const topIds = [...listingTotals.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
      const allListingIds = [...listingTotals.keys()];
      const { data: topListings, error: topListingsError } = allListingIds.length
        ? await admin.from("anuncios").select("id,titulo,categoria,cidade,estado,status,usuario_id").in("id", allListingIds)
        : { data: [], error: null };
      if (topListingsError) return reply({ error: "Não foi possível carregar os anúncios em destaque nos indicadores." }, 503);
      const realOwnerIds = new Set(confirmedProfiles.map((profile: any) => profile.id));
      const listingDetails = new Map((topListings || []).filter((row: any) => realOwnerIds.has(row.usuario_id)).map((row: any) => [row.id, row]));
      const realListingIds = new Set((listingsResult.data || []).filter((row: any) => {
        const ownerIsConfirmed = realOwnerIds.has(row.usuario_id);
        const created = row.criado_em || row.created_at;
        return ownerIsConfirmed && created && new Date(created).getTime() >= Date.parse(since);
      }).map((row: any) => row.id));
      const verifiedNewAccounts = confirmedProfiles.filter((profile: any) => profile.criado_em && new Date(profile.criado_em).getTime() >= Date.parse(since)).length;
      const realTopIds = topIds.filter(([id]) => listingDetails.has(id));
      const realListingCounts = (listingEvents.data || []).filter((row: any) => listingDetails.has(row.listing_id))
        .reduce((acc: Record<string, number>, row: any) => { acc[row.event_type] = (acc[row.event_type] || 0) + 1; return acc; }, {});
      return reply({
        success: true,
        periodDays: 30,
        since,
        measurement: "visitas únicas por sessão, após 3 segundos visíveis; contas somente com e-mail ou telefone confirmado; tráfego administrativo excluído",
        totals: {
          listingViews: realListingCounts.view || 0,
          listingClicks: realListingCounts.click || 0,
          listingContacts: realListingCounts.contact || 0,
          listingEvents: Object.values(realListingCounts).reduce((sum, value) => sum + value, 0),
          pageViews: uniqueSessions(realAcquisitionEvents.filter((row: any) => row.event_name === "page_view")),
          signups: verifiedNewAccounts,
          verifiedAccounts: confirmedProfiles.length,
          listingCreated: realListingIds.size,
          acquisitionEvents: realAcquisitionEvents.length,
        },
        listingEventsByType: realListingCounts,
        acquisitionByEvent,
        acquisitionByDay: [...dailySessions.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([day, sessions]) => ({ day, total: sessions.size })),
        acquisitionByState: [...stateSessions.entries()].sort((a, b) => b[1].size - a[1].size).map(([state, sessions]) => ({ state, total: sessions.size })),
        acquisitionBySource: [...sourceSessions.entries()].sort((a, b) => b[1].size - a[1].size).map(([source, sessions]) => ({ source, total: sessions.size })),
        topListings: realTopIds.map(([id, events]) => ({ ...(listingDetails.get(id) || { id, titulo: "Anúncio indisponível" }), events })),
        checkedAt: new Date().toISOString(),
      });
    }

    if (body?.action === "assistant_context") {
      if (!isAdmin) return reply({ error: "Acesso restrito ao administrador." }, 403);
      const [users, listings, pending, active, sold, rejected, payments, conversations, messages, leads, agentTasks, recentListings] = await Promise.all([
        admin.from("perfis").select("id", { count: "exact", head: true }),
        admin.from("anuncios").select("id", { count: "exact", head: true }),
        admin.from("anuncios").select("id", { count: "exact", head: true }).eq("status", "pendente"),
        admin.from("anuncios").select("id", { count: "exact", head: true }).eq("status", "ativo"),
        admin.from("anuncios").select("id", { count: "exact", head: true }).eq("status", "vendido"),
        admin.from("anuncios").select("id", { count: "exact", head: true }).eq("status", "rejeitado"),
        admin.from("payment_orders").select("id,status,amount,kind,created_at", { count: "exact" }).order("created_at", { ascending: false }).limit(10),
        admin.from("conversas").select("id", { count: "exact", head: true }),
        admin.from("mensagens").select("id", { count: "exact", head: true }),
        admin.from("acquisition_leads").select("id,status", { count: "exact" }).limit(200),
        admin.from("owner_agent_tasks").select("id,status,priority", { count: "exact" }).limit(500),
        admin.from("anuncios").select("id,titulo,categoria,preco,cidade,estado,status,updated_at").order("updated_at", { ascending: false }).limit(5),
      ]);
      const results = [users,listings,pending,active,sold,rejected,payments,conversations,messages,leads,agentTasks,recentListings];
      if (results.some(x => x.error)) return reply({ error: "Não foi possível reunir todos os indicadores do painel agora." }, 503);
      const countBy = (rows, key) => (rows || []).reduce((acc, row) => {
        const value = String(row[key] ?? "desconhecido");
        acc[value] = (acc[value] || 0) + 1;
        return acc;
      }, {});
      return reply({
        success: true,
        checkedAt: new Date().toISOString(),
        metrics: {
          users: users.count || 0,
          listings: listings.count || 0,
          listingsByStatus: { pending: pending.count || 0, active: active.count || 0, sold: sold.count || 0, rejected: rejected.count || 0 },
          paymentOrders: payments.count || 0,
          recentPaymentStatuses: countBy(payments.data, "status"),
          conversations: conversations.count || 0,
          messages: messages.count || 0,
          acquisitionLeads: leads.count || 0,
          leadsByStatus: countBy(leads.data, "status"),
          agentTasks: agentTasks.count || 0,
          agentTasksByStatus: countBy(agentTasks.data, "status"),
          agentTasksByPriority: countBy(agentTasks.data, "priority"),
        },
        recentListings: recentListings.data || [],
        recentPayments: (payments.data || []).map(({ id, status, amount, kind, created_at }) => ({ id, status, amount, kind, created_at })),
      });
    }

    if (body?.action === "system_health") {
      const checks = await Promise.all([
        admin.from("perfis").select("id", { count: "exact", head: true }),
        admin.from("anuncios").select("id", { count: "exact", head: true }),
        admin.from("payment_orders").select("id", { count: "exact", head: true }),
        admin.from("conversas").select("id", { count: "exact", head: true }),
        admin.from("mensagens").select("id", { count: "exact", head: true }),
        admin.from("owner_agent_reports").select("id", { count: "exact", head: true }),
      ]);
      const names = ["Usuários","Anúncios","Pedidos de pagamento","Conversas","Mensagens","Relatórios dos agentes"];
      const services = checks.map((item, i) => ({ name: names[i], ok: !item.error, count: item.count || 0, detail: item.error ? "Falha ao consultar" : "Conexão e consulta funcionando" }));
      return reply({ success: services.every(x => x.ok), checkedAt: new Date().toISOString(), services });
    }

    if (body?.action === "review_partner_application") {
      const applicationId = String(body.applicationId ?? "");
      const decision = String(body.decision ?? "");
      if (!uuid(applicationId) || !["aprovado", "rejeitado"].includes(decision)) return reply({ error: "Dados de análise inválidos." }, 400);
      const { data: application, error: appError } = await admin.from("partner_applications")
        .select("id,user_id,business_name,business_type,status").eq("id", applicationId).maybeSingle();
      if (appError) throw appError;
      if (!application) return reply({ error: "Solicitação não encontrada." }, 404);
      if (application.status !== "pendente") return reply({ error: "Esta solicitação já foi analisada." }, 409);
      const { data: reviewed, error: reviewError } = await admin.from("partner_applications")
        .update({ status: decision, reviewed_at: new Date().toISOString(), reviewed_by: userId })
        .eq("id", applicationId).eq("status", "pendente").select("id").maybeSingle();
      if (reviewError) throw reviewError;
      if (!reviewed) return reply({ error: "A solicitação já foi alterada por outro administrador." }, 409);
      if (decision === "aprovado") {
        const { data: existing, error: existingError } = await admin.from("partner_accounts")
          .select("user_id").eq("user_id", application.user_id).maybeSingle();
        if (existingError) throw existingError;
        if (existing) {
          const { error } = await admin.from("partner_accounts").update({
            application_id: application.id, business_name: application.business_name,
            business_type: application.business_type, status: "ativo", approved_at: new Date().toISOString(), approved_by: userId,
          }).eq("user_id", application.user_id);
          if (error) throw error;
        } else {
          const { error } = await admin.from("partner_accounts").insert({
            user_id: application.user_id, application_id: application.id,
            business_name: application.business_name, business_type: application.business_type,
            status: "ativo", approved_by: userId,
          });
          if (error) throw error;
        }
      }
      return reply({ success: true, decision, businessName: application.business_name });
    }

    if (body?.action === "update_acquisition_lead") {
      const leadId = String(body.leadId ?? "");
      const next = String(body.status ?? "");
      if (!uuid(leadId) || !["novo", "em_contato", "qualificado", "convertido", "descartado"].includes(next)) return reply({ error: "Dados de atualização inválidos." }, 400);
      const { data, error } = await admin.from("acquisition_leads").update({ status: next, updated_at: new Date().toISOString() }).eq("id", leadId).select("id,status").maybeSingle();
      if (error) throw error;
      if (!data) return reply({ error: "Interessado não encontrado." }, 404);
      return reply({ success: true, lead: data });
    }

    if (body?.action === "moderate_listing") {
      const listingId = String(body.listingId ?? "");
      const nextStatus = String(body.status ?? "");
      if (!uuid(listingId)) return reply({ error: "ID de anúncio inválido." }, 400);
      if (!["ativo", "rejeitado"].includes(nextStatus)) return reply({ error: "Status de moderação inválido." }, 400);
      const { data: candidate, error: candidateError } = await admin.from("anuncios")
        .select("id,usuario_id,pagamento_status,status").eq("id", listingId).eq("status", "pendente").maybeSingle();
      if (candidateError) throw candidateError;
      if (!candidate) return reply({ error: "Anúncio pendente não encontrado ou já moderado." }, 404);
      if (nextStatus === "ativo") {
        const { data: owner, error: ownerError } = await admin.from("perfis").select("plano_status").eq("id", candidate.usuario_id).maybeSingle();
        if (ownerError) throw ownerError;
        // Publicação básica gratuita: não exigir pagamento ou assinatura para aprovar.
        // Pagamento é exigido somente pela contratação opcional de destaque/turbinamento.
      }
      const { data: listing, error: moderationError } = await admin.from("anuncios").update({ status: nextStatus })
        .eq("id", listingId).eq("status", "pendente").select("id,status").maybeSingle();
      if (moderationError) throw moderationError;
      if (!listing) return reply({ error: "Anúncio pendente não encontrado ou já moderado." }, 404);
      return reply({ success: true, listing });
    }

    const [users, ads, pending, paid, orders, latestAds, boosts, stores, acquisitionLeads, acquisitionEvents, partnerApps, partnerAccounts] = await Promise.all([
      admin.from("perfis").select("id", { count: "exact", head: true }),
      admin.from("anuncios").select("id", { count: "exact", head: true }),
      admin.from("anuncios").select("id", { count: "exact", head: true }).eq("status", "pendente"),
      admin.from("payment_orders").select("amount").eq("status", "PAID"),
      admin.from("payment_orders").select("id,user_id,kind,amount,status,created_at").order("created_at", { ascending: false }).limit(30),
      admin.from("anuncios").select("id,titulo,preco,status,usuario_id,pagamento_status,criado_em").order("criado_em", { ascending: false }).limit(30),
      admin.from("ad_boosts").select("id", { count: "exact", head: true }).eq("status", "active"),
      admin.from("store_plans").select("id", { count: "exact", head: true }).eq("status", "active"),
      admin.from("acquisition_leads").select("id,contact_name,business_name,email,phone,lead_type,category,city,state,source,referral_code,status,created_at", { count: "exact" }).order("created_at", { ascending: false }).limit(100),
      admin.from("acquisition_events").select("event_name,region_state,source,created_at").order("created_at", { ascending: false }).limit(1000),
      admin.from("partner_applications").select("id,user_id,business_name,business_type,contact_name,phone,city,state,status,created_at,reviewed_at,founder_campaign_code,founder_number").eq("founder_campaign_code", "fundadores-500").order("created_at", { ascending: false }).limit(500),
      admin.from("partner_accounts").select("user_id", { count: "exact", head: true }).eq("status", "ativo"),
    ]);
    const queryError = [users, ads, pending, paid, orders, latestAds, boosts, stores, acquisitionLeads, acquisitionEvents, partnerApps, partnerAccounts].find(x => x.error);
    if (queryError?.error) throw new Error("Não foi possível carregar todos os dados administrativos: " + queryError.error.message);
    const listingOwnerIds = [...new Set((latestAds.data || []).map((row: any) => row.usuario_id).filter(Boolean))];
    const { data: listingOwners, error: listingOwnersError } = listingOwnerIds.length
      ? await admin.from("perfis").select("id,plano_status").in("id", listingOwnerIds)
      : { data: [], error: null };
    if (listingOwnersError) throw listingOwnersError;
    const ownerPlanStatus = new Map((listingOwners || []).map((row: any) => [row.id, row.plano_status]));
    const adminListings = (latestAds.data || []).map((row: any) => {
      // A publicação básica é gratuita para todos. Pagamento é opcional e serve apenas para destaque/turbinamento.
      const canApprove = true;
      return { ...row, canApprove, moderationBlockReason: null };
    });
    const [founderTotal, founderPending, founderApproved, founderRejected] = await Promise.all([
      admin.from("partner_applications").select("id", { count: "exact", head: true }).eq("founder_campaign_code", "fundadores-500"),
      admin.from("partner_applications").select("id", { count: "exact", head: true }).eq("founder_campaign_code", "fundadores-500").eq("status", "pendente"),
      admin.from("partner_applications").select("id", { count: "exact", head: true }).eq("founder_campaign_code", "fundadores-500").eq("status", "aprovado"),
      admin.from("partner_applications").select("id", { count: "exact", head: true }).eq("founder_campaign_code", "fundadores-500").eq("status", "rejeitado"),
    ]);
    const founderError = [founderTotal, founderPending, founderApproved, founderRejected].find(x => x.error);
    if (founderError?.error) throw new Error("Não foi possível calcular o progresso dos parceiros fundadores: " + founderError.error.message);
    const founderCount = founderTotal.count || 0;
    const revenue = (paid.data || []).reduce((sum: number, row: any) => sum + Number(row.amount || 0), 0);
    const byState = (acquisitionLeads.data || []).reduce((acc: Record<string, number>, row: any) => { const uf = String(row.state || "").trim().toUpperCase(); if (uf) acc[uf] = (acc[uf] || 0) + 1; return acc; }, {});
    return reply({
      totals: {
        users: users.count || 0, ads: ads.count || 0, pendingAds: pending.count || 0,
        paidRevenue: revenue, activeBoosts: boosts.count || 0, activeStores: stores.count || 0,
        activePartners: partnerAccounts.count || 0, pendingPartners: founderPending.count || 0,
      },
      orders: orders.data || [], listings: adminListings, partnerApplications: partnerApps.data || [],
      founderCampaign: { total: founderCount, pending: founderPending.count || 0, approved: founderApproved.count || 0, rejected: founderRejected.count || 0, remainingTarget: Math.max(0, 500 - founderCount), progressPercent: Math.min(100, Math.round(founderCount / 500 * 100)) },
      acquisition: { total: acquisitionLeads.count || 0, byState, newLeads: (acquisitionLeads.data || []).filter(x => x.status === "novo").length, leads: acquisitionLeads.data || [], events: acquisitionEvents.data || [] },
    });
  } catch (error) {
    console.error("Admin dashboard error", error);
    return reply({ error: error instanceof Error ? error.message : "Erro ao carregar painel." }, 500);
  }
});
