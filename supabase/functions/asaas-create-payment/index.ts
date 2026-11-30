import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
const datePlusDays = (days: number) => {
  const d = new Date(); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10);
};

const BOOSTS: Record<string, { amount: number; days: number }> = {
  boost_1d10: { amount: 10, days: 1 },
  boost_1d15: { amount: 15, days: 1 },
  boost_2d10: { amount: 20, days: 2 },
  boost_7d50: { amount: 50, days: 7 },
  boost_15d100: { amount: 100, days: 15 },
  boost_30d200: { amount: 200, days: 30 },
  founder_7d: { amount: 0, days: 7 },
};
const STORES: Record<string, number> = { loja_fundador: 39, loja_basica: 39.90, loja_pro: 79.90, loja_premium: 129.90, loja_rede: 199.90 };

// Mais investimento médio por dia dá maior prioridade na distribuição; não garante compradores.
const reachMultiplierForDailyBudget = (daily: number, days: number) => {
  const spendTier = daily >= 50 ? 10 : daily >= 35 ? 7 : daily >= 20 ? 5 : daily >= 15 ? 3 : 2;
  const durationTier = days >= 30 ? 5 : days >= 15 ? 3 : days >= 7 ? 2 : days >= 3 ? 1 : 0;
  // A coluna ad_boosts.reach_multiplier aceita valores de 1 a 10.
  // Limitar a soma evita falha de INSERT nos maiores orçamentos e durações.
  return Math.min(10, Math.max(1, spendTier + durationTier));
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Método não permitido." }, 405);

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const anonKey = (() => {
      const raw = Deno.env.get("SUPABASE_PUBLISHABLE_KEYS");
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed.default) return parsed.default as string;
      }
      const fallback = Deno.env.get("SUPABASE_ANON_KEY");
      if (fallback) return fallback;
      throw new Error("Chave Supabase SUPABASE_PUBLISHABLE_KEYS não disponível no ambiente.");
    })();
    const serviceKey = (() => {
      const raw = Deno.env.get("SUPABASE_SECRET_KEYS");
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed.default) return parsed.default as string;
      }
      const fallback = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
      if (fallback) return fallback;
      throw new Error("Chave Supabase SUPABASE_SECRET_KEYS não disponível no ambiente.");
    })();
    const apiKey = (Deno.env.get("ASAAS_API_KEY") || "").trim();
    if (!apiKey) return json({ error: "Integração Asaas ainda não configurada no servidor. Configure ASAAS_API_KEY nos secrets do Supabase." }, 503);
    const keyEnvironment = apiKey.startsWith("$aact_hmlg_") ? "sandbox" : apiKey.startsWith("$aact_prod_") ? "production" : "legacy";
    const apiUrl = keyEnvironment === "sandbox"
      ? "https://api-sandbox.asaas.com/v3"
      : keyEnvironment === "production"
        ? "https://api.asaas.com/v3"
        : (Deno.env.get("ASAAS_API_URL") || "https://api.asaas.com/v3").replace(/\/$/, "");
    const headers = { "Content-Type": "application/json", access_token: apiKey };

    const auth = req.headers.get("Authorization");
    if (!auth) return json({ error: "Faça login para continuar." }, 401);
    const userClient = createClient(supabaseUrl, anonKey, { global: { headers: { Authorization: auth } } });
    const { data: userData, error: userError } = await userClient.auth.getUser();
    if (userError || !userData.user) return json({ error: "Sessão inválida. Entre novamente." }, 401);
    const user = userData.user;
    const admin = createClient(supabaseUrl, serviceKey);
    const body = await req.json();
    const kind = String(body.kind || "");
    const billingType = String(body.billingType || "");
    const listingId = body.listingId ? String(body.listingId) : null;
    const planCode = body.planCode ? String(body.planCode) : null;
    const storeName = String(body.storeName || "").trim();

    if (!["boost", "store"].includes(kind)) return json({ error: "Publicação de anúncios é gratuita. Escolha um turbinamento ou plano de loja." }, 400);
    const recurring = kind === "store";
    if (recurring && billingType !== "CREDIT_CARD") {
      return json({ error: "Para plano mensal e loja, escolha cartão de crédito no checkout seguro do Asaas. O Giro Fácil não solicita CPF." }, 400);
    }
    if (!recurring && billingType !== "PIX") {
      return json({ error: "Para esta cobrança, a opção disponível sem cadastro de CPF no Giro Fácil é PIX." }, 400);
    }

    let amount = 0;
    let durationDays = 0;
    let dailyBudget = 0;
    if (kind === "boost") {
      if (!listingId) return json({ error: "Selecione o anúncio que deseja turbinar." }, 400);
      if (planCode === "boost_custom") {
        const customValue = Number(body.customAmount);
        durationDays = Math.floor(Number(body.customDays) || 0);
        const customMode = String(body.customMode || "total");
        if (!Number.isFinite(customValue) || customValue < 10 || customValue > 5000 || durationDays < 1 || durationDays > 30 || !["total", "daily"].includes(customMode)) {
          return json({ error: "Orçamento personalizado: mínimo de R$ 10, duração de 1 a 30 dias e máximo de R$ 5.000 no total." }, 400);
        }
        amount = customMode === "daily" ? customValue * durationDays : customValue;
        if (amount > 5000) return json({ error: "O orçamento total não pode ultrapassar R$ 5.000." }, 400);
        dailyBudget = amount / durationDays;
      } else {
        const selected = planCode ? BOOSTS[planCode] : null;
        if (!selected) return json({ error: "Opção de turbinamento inválida." }, 400);
        amount = selected.amount; durationDays = selected.days;
      }
    }
    if (kind === "store") {
      if (!planCode || !(planCode in STORES) || storeName.length < 2) return json({ error: "Escolha um plano de loja e informe o nome da loja." }, 400);
      amount = STORES[planCode];
      if (planCode === "loja_fundador") {
        const { data: founderApplication, error: founderApplicationError } = await admin.from("partner_applications")
          .select("id,founder_number").eq("user_id", user.id).eq("founder_campaign_code", "fundadores-500")
          .eq("status", "aprovado").not("founder_number", "is", null).order("created_at", { ascending: false }).limit(1).maybeSingle();
        if (founderApplicationError) throw founderApplicationError;
        const { data: partnerAccount, error: partnerAccountError } = await admin.from("partner_accounts")
          .select("status,business_name").eq("user_id", user.id).maybeSingle();
        if (partnerAccountError) throw partnerAccountError;
        if (!founderApplication || partnerAccount?.status !== "ativo") return json({ error: "O plano de R$ 39/mês é exclusivo para Parceiros Fundadores aprovados." }, 403);
        const { data: existingFounderPlan, error: existingFounderPlanError } = await admin.from("store_plans")
          .select("id,status").eq("user_id", user.id).eq("plan_code", "loja_fundador")
          .in("status", ["active", "awaiting_payment"]).limit(1).maybeSingle();
        if (existingFounderPlanError) throw existingFounderPlanError;
        if (existingFounderPlan) return json({ error: "Você já possui uma assinatura ou checkout do plano fundador." }, 409);
      }
    }
    const { data: currentProfile, error: currentProfileError } = await admin.from("perfis").select("papel,nome,asaas_customer_id").eq("id", user.id).maybeSingle();
    if (currentProfileError) throw new Error("Não foi possível verificar o perfil administrativo.");
    const isAdmin = currentProfile?.papel === "admin";
    let founderPlanForBoost: { id: string; founder_turbo_claimed_at: string | null } | null = null;
    const freeFounderBoost = kind === "boost" && planCode === "founder_7d" && !isAdmin;
    if (freeFounderBoost) {
      durationDays = 7; amount = 0;
      const { data: founderPlan, error: founderPlanError } = await admin.from("store_plans")
        .select("id,founder_turbo_claimed_at").eq("user_id", user.id).eq("plan_code", "loja_fundador")
        .eq("status", "active").limit(1).maybeSingle();
      if (founderPlanError) throw founderPlanError;
      if (!founderPlan) return json({ error: "O turbo gratuito é liberado após a primeira mensalidade do plano Parceiro Fundador." }, 403);
      if (founderPlan.founder_turbo_claimed_at) return json({ error: "Seu benefício de turbo de 7 dias já foi utilizado." }, 409);
      founderPlanForBoost = founderPlan;
    }
    const freeAdminBoost = kind === "boost" && isAdmin;
    if (!Number.isFinite(amount) || (amount <= 0 && !freeAdminBoost && !freeFounderBoost)) return json({ error: "Preço inválido." }, 400);
    if (freeAdminBoost) amount = 0;

    if (kind === "boost") {
      if (!listingId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(listingId)) return json({ error: "Selecione um anúncio válido." }, 400);
      const { data: listing, error } = await admin.from("anuncios").select("id,usuario_id,status").eq("id", listingId).eq("usuario_id", user.id).maybeSingle();
      if (error || !listing) return json({ error: "Anúncio não encontrado para esta conta." }, 404);
      if (freeFounderBoost && listing.status !== "ativo") return json({ error: "Escolha um anúncio ativo para usar o turbo promocional." }, 409);
    }

    if (freeAdminBoost) {
      const now = new Date();
      const endsAt = new Date(now.getTime() + durationDays * 24 * 60 * 60 * 1000);
      const { data: freeOrder, error: freeOrderError } = await admin.from("payment_orders").insert({
        user_id: user.id, listing_id: listingId, kind: "boost", billing_type: billingType,
        amount: 0, status: "PAID", asaas_customer_id: null,
      }).select("id").single();
      if (freeOrderError || !freeOrder) throw new Error("Não foi possível registrar o turbinamento gratuito do administrador.");
      const baseAmount = planCode === "boost_custom" ? (String(body.customMode || "total") === "daily" ? Number(body.customAmount) : Number(body.customAmount) / durationDays) : ((BOOSTS[planCode!]?.amount || 10) / Math.max(1, durationDays));
      const { error: freeBoostError } = await admin.from("ad_boosts").insert({
        order_id: freeOrder.id, user_id: user.id, listing_id: listingId, plan_code: planCode,
        duration_days: durationDays, amount: 0, reach_multiplier: reachMultiplierForDailyBudget(baseAmount, durationDays),
        status: "active", starts_at: now.toISOString(), ends_at: endsAt.toISOString(),
      });
      if (freeBoostError) throw new Error("O pedido foi registrado, mas não foi possível ativar o turbinamento gratuito.");
      return json({ orderId: freeOrder.id, kind, billingType, amount: 0, status: "ACTIVE", freeForAdmin: true, startsAt: now.toISOString(), endsAt: endsAt.toISOString(), durationDays });
    }

    if (freeFounderBoost && founderPlanForBoost) {
      const claimedAt = new Date().toISOString();
      const { data: claimedPlan, error: claimError } = await admin.from("store_plans")
        .update({ founder_turbo_claimed_at: claimedAt }).eq("id", founderPlanForBoost.id)
        .is("founder_turbo_claimed_at", null).select("id").maybeSingle();
      if (claimError) throw claimError;
      if (!claimedPlan) return json({ error: "O benefício já foi utilizado em outro anúncio." }, 409);
      const { data: freeOrder, error: freeOrderError } = await admin.from("payment_orders").insert({
        user_id: user.id, listing_id: listingId, kind: "boost", billing_type: "PIX",
        amount: 0, status: "PAID", asaas_customer_id: null, plan_code: "founder_7d", duration_days: 7,
      }).select("id").single();
      if (freeOrderError || !freeOrder) {
        await admin.from("store_plans").update({ founder_turbo_claimed_at: null }).eq("id", founderPlanForBoost.id).eq("founder_turbo_claimed_at", claimedAt);
        throw new Error("Não foi possível registrar o benefício gratuito.");
      }
      const starts = new Date(); const ends = new Date(starts.getTime() + 7 * 86400000);
      const { error: freeBoostError } = await admin.from("ad_boosts").insert({
        order_id: freeOrder.id, user_id: user.id, listing_id: listingId, plan_code: "founder_7d",
        duration_days: 7, amount: 0, reach_multiplier: 3, status: "active",
        starts_at: starts.toISOString(), ends_at: ends.toISOString(),
      });
      if (freeBoostError) {
        await admin.from("store_plans").update({ founder_turbo_claimed_at: null }).eq("id", founderPlanForBoost.id).eq("founder_turbo_claimed_at", claimedAt);
        await admin.from("payment_orders").delete().eq("id", freeOrder.id);
        throw new Error("Não foi possível ativar o turbo promocional.");
      }
      return json({ orderId: freeOrder.id, kind: "boost", amount: 0, status: "ACTIVE", freeForFounder: true, startsAt: starts.toISOString(), endsAt: ends.toISOString(), durationDays: 7 });
    }

    // Recupera cobrança PIX já criada quando a tentativa anterior falhou somente ao buscar o QR Code.
    // Isso evita criar uma segunda cobrança para o mesmo anúncio/valor.
    if (kind === "boost" && billingType === "PIX" && !freeFounderBoost) {
      const { data: previousOrder } = await admin.from("payment_orders")
        .select("id,asaas_payment_id,amount,status")
        .eq("user_id", user.id).eq("listing_id", listingId)
        .eq("kind", "boost").eq("billing_type", "PIX")
        .eq("status", "FAILED").not("asaas_payment_id", "is", null)
        .order("created_at", { ascending: false }).limit(1).maybeSingle();
      if (previousOrder?.asaas_payment_id && Number(previousOrder.amount) === Number(amount)) {
        // Diagnóstico seguro: confirma quais chaves Pix a MESMA chave de API do servidor enxerga.
        // Não registra nem retorna valores das chaves.
        const pixKeysResponse = await fetch(`${apiUrl}/pix/addressKeys?offset=0&limit=100`, {
          method: "GET",
          headers: { ...headers, Accept: "application/json", "User-Agent": "GiroFacilBR/1.0" },
        });
        const pixKeys = await pixKeysResponse.json().catch(() => ({}));
        if (!pixKeysResponse.ok) {
          const keyError = pixKeys.errors?.[0]?.description || pixKeys.message || "Não foi possível consultar as chaves Pix da conta autenticada pela API.";
          throw new Error(`A tela do Asaas mostra chaves cadastradas, mas a API do Giro Fácil não conseguiu consultá-las. HTTP ${pixKeysResponse.status}: ${String(keyError).slice(0,180)}. Isso pode indicar chave de API de outra conta/ambiente. Nenhuma nova cobrança foi criada.`);
        }
        // Asaas orienta consultar novamente chaves em AWAITING_ACTIVATION para atualizar o status.
        const pendingKeys = (pixKeys.data || []).filter((key: any) => key.status === "AWAITING_ACTIVATION" && key.id);
        for (const pendingKey of pendingKeys) {
          await fetch(`${apiUrl}/pix/addressKeys/${encodeURIComponent(pendingKey.id)}`, {
            method: "GET",
            headers: { ...headers, Accept: "application/json", "User-Agent": "GiroFacilBR/1.0" },
          });
        }
        const refreshedKeysResponse = pendingKeys.length
          ? await fetch(`${apiUrl}/pix/addressKeys?offset=0&limit=100`, {
              method: "GET",
              headers: { ...headers, Accept: "application/json", "User-Agent": "GiroFacilBR/1.0" },
            })
          : pixKeysResponse;
        const refreshedKeys = await refreshedKeysResponse.json().catch(() => pixKeys);
        const activePixKeys = (refreshedKeys.data || []).filter((key: any) => key.status === "ACTIVE").length;
        if (!refreshedKeysResponse.ok || activePixKeys === 0) {
          const visibleStatuses = [...new Set((refreshedKeys.data || []).map((key: any) => key.status).filter(Boolean))].join(", ") || "nenhuma chave";
          const pendingMessage = visibleStatuses.includes("AWAITING_ACTIVATION")
            ? "A chave Pix ainda está em processamento de ativação pelo Asaas. Aguarde a atualização do status na conta; não é necessário cadastrar outra chave."
            : `A API consultou a conta Asaas, mas ainda não encontrou chave Pix ativa (status: ${visibleStatuses}).`;
          throw new Error(`${pendingMessage} Nenhuma nova cobrança foi criada.`);
        }
        const recoveredResponse = await fetch(`${apiUrl}/payments/${encodeURIComponent(previousOrder.asaas_payment_id)}/pixQrCode`, {
          method: "GET",
          headers: { ...headers, Accept: "application/json", "User-Agent": "GiroFacilBR/1.0" },
        });
        const recovered = await recoveredResponse.json().catch(() => ({}));
        if (recoveredResponse.ok && recovered.payload && recovered.encodedImage) {
          const { error: recoverySaveError } = await admin.from("payment_orders").update({
            pix_copy_paste: recovered.payload,
            pix_encoded_image: recovered.encodedImage,
            status: "AWAITING_PAYMENT",
            updated_at: new Date().toISOString(),
          }).eq("id", previousOrder.id);
          if (recoverySaveError) throw new Error("O QR Code foi recuperado, mas não foi possível salvar no pedido existente.");
          const { data: existingBoost } = await admin.from("ad_boosts").select("id").eq("order_id", previousOrder.id).maybeSingle();
          if (!existingBoost) {
            const { error: recoveredBoostError } = await admin.from("ad_boosts").insert({
              order_id: previousOrder.id, user_id: user.id, listing_id: listingId, plan_code: planCode,
              duration_days: durationDays, amount,
              reach_multiplier: reachMultiplierForDailyBudget(dailyBudget || amount / Math.max(1, durationDays), durationDays),
              status: "awaiting_payment",
            });
            if (recoveredBoostError) throw new Error("QR Code recuperado, mas não foi possível vincular o turbinamento.");
          }
          return json({
            orderId: previousOrder.id, paymentId: previousOrder.asaas_payment_id,
            kind, billingType: "PIX", amount, status: "AWAITING_PAYMENT",
            pixCopyPaste: recovered.payload, pixEncodedImage: recovered.encodedImage,
            pixExpirationDate: recovered.expirationDate || null,
            recoveredExistingCharge: true,
            message: "Recuperamos o PIX que já havia sido criado. Não é necessário gerar outra cobrança.",
          });
        }
        const apiReason = recovered.errors?.[0]?.description || recovered.message || recovered.error || "O Asaas ainda não disponibilizou o QR Code.";
        throw new Error(`Já existe uma cobrança Asaas para este anúncio (ID ${previousOrder.asaas_payment_id}), mas o QR Code não foi recuperado. HTTP ${recoveredResponse.status}: ${String(apiReason).slice(0, 220)}. Não gere outra cobrança.`);
      }
    }

    const { data: order, error: orderError } = await admin.from("payment_orders").insert({
      user_id: user.id, listing_id: listingId, kind, billing_type: billingType,
      amount, status: "CREATING", asaas_customer_id: null, plan_code: planCode,
      duration_days: durationDays || null,
    }).select("id").single();
    if (orderError || !order) throw new Error("Não foi possível registrar o pedido de pagamento.");


    const itemName = kind === "boost" ? "Turbinamento Giro Fácil BR"
      : planCode === "loja_fundador" ? "Plano Parceiro Fundador Giro Fácil BR"
      : `Plano de loja Giro Fácil BR - ${storeName}`;
    const itemDescription = kind === "boost" ? `Destaque ${planCode} por ${durationDays} dia(s), orçamento total R$ ${amount.toFixed(2)}`
      : planCode === "loja_fundador" ? "Assinatura mensal de Parceiro Fundador por R$ 39,00"
      : `Assinatura mensal da loja ${storeName} (${planCode})`;

    // PIX direto no Giro Fácil: ativa somente quando o pagador fornece CPF/CNPJ verdadeiro.
    // Sem esse dado, mantém o checkout hospedado atual para não quebrar clientes existentes.
    if (kind === "boost" && billingType === "PIX" && !freeFounderBoost) {
      const cpfCnpj = String(body.cpfCnpj || "").replace(/\D/g, "");
      const customerName = String(body.customerName || currentProfile?.nome || "").trim();
      if ((cpfCnpj && customerName.length >= 2) || currentProfile?.asaas_customer_id) {
        let customerId = currentProfile?.asaas_customer_id || null;
        // IDs de clientes são específicos da conta e do ambiente Asaas.
        // Valide o ID salvo antes de reutilizá-lo; IDs antigos de Sandbox podem existir no perfil.
        if (customerId) {
          const customerCheck = await fetch(`${apiUrl}/customers/${encodeURIComponent(customerId)}`, { headers });
          if (customerCheck.status === 404) {
            customerId = null;
          } else if (!customerCheck.ok) {
            const checkError = await customerCheck.json().catch(() => ({}));
            throw new Error(checkError.errors?.[0]?.description || checkError.message || "Não foi possível validar o cadastro do cliente no Asaas.");
          }
        }
        if (!customerId) {
          const customerResponse = await fetch(`${apiUrl}/customers`, {
            method: "POST", headers,
            body: JSON.stringify({
              name: customerName, cpfCnpj,
              email: user.email || undefined,
              mobilePhone: currentProfile?.telefone || undefined,
              externalReference: user.id,
              notificationDisabled: true,
            }),
          });
          const customer = await customerResponse.json();
          if (!customerResponse.ok || !customer.id) {
            await admin.from("payment_orders").update({ status: "FAILED" }).eq("id", order.id);
            const reason = customer.errors?.[0]?.description || customer.message || "Não foi possível validar o cadastro do pagador no Asaas.";
            throw new Error(reason);
          }
          customerId = customer.id;
          await admin.from("perfis").update({ asaas_customer_id: customerId }).eq("id", user.id);
        }
        const paymentResponse = await fetch(`${apiUrl}/lean/payments`, {
          method: "POST", headers,
          body: JSON.stringify({
            customer: customerId, billingType: "PIX", value: amount,
            dueDate: datePlusDays(1), description: itemDescription,
            externalReference: order.id,
          }),
        });
        const payment = await paymentResponse.json();
        if (!paymentResponse.ok || !payment.id) {
          await admin.from("payment_orders").update({ status: "FAILED" }).eq("id", order.id);
          const reason = payment.errors?.[0]?.description || payment.message || "O Asaas não conseguiu criar a cobrança PIX.";
          throw new Error(reason);
        }
        const qrResponse = await fetch(`${apiUrl}/payments/${payment.id}/pixQrCode`, { headers });
        const qr = await qrResponse.json();
        if (!qrResponse.ok || !qr.payload || !qr.encodedImage) {
          await admin.from("payment_orders").update({ status: "FAILED", asaas_payment_id: payment.id }).eq("id", order.id);
          throw new Error("A cobrança foi criada, mas o Asaas não retornou o QR Code PIX. Não gere outra cobrança; consulte o pedido.");
        }
        const { error: savedPaymentError } = await admin.from("payment_orders").update({
          asaas_customer_id: customerId, asaas_payment_id: payment.id,
          payment_url: payment.invoiceUrl || null, pix_copy_paste: qr.payload,
          pix_encoded_image: qr.encodedImage, status: "AWAITING_PAYMENT",
          updated_at: new Date().toISOString(),
        }).eq("id", order.id);
        if (savedPaymentError) throw new Error("PIX criado, mas não foi possível salvar os dados do pagamento.");
        const { error: boostInsertError } = await admin.from("ad_boosts").insert({
          order_id: order.id, user_id: user.id, listing_id: listingId, plan_code: planCode,
          duration_days: durationDays, amount,
          reach_multiplier: reachMultiplierForDailyBudget(dailyBudget || amount / Math.max(1, durationDays), durationDays),
          status: "awaiting_payment",
        });
        if (boostInsertError) throw new Error("PIX criado, mas não foi possível registrar o turbinamento.");
        // Acrescenta eventos de pagamento ao webhook existente sem remover eventos já configurados.
        try {
          const webhookUrl = `${supabaseUrl}/functions/v1/asaas-webhook`;
          const listResponse = await fetch(`${apiUrl}/webhooks`, { headers });
          if (listResponse.ok) {
            const list = await listResponse.json();
            const current = (list.data || []).find((item: any) => item.url === webhookUrl);
            if (current?.id) {
              const events = [...new Set([...(current.events || []),
                "PAYMENT_CREATED", "PAYMENT_CONFIRMED", "PAYMENT_RECEIVED",
                "PAYMENT_OVERDUE", "PAYMENT_REFUNDED", "PAYMENT_PARTIALLY_REFUNDED"
              ])];
              await fetch(`${apiUrl}/webhooks/${current.id}`, {
                method: "PUT", headers, body: JSON.stringify({ events }),
              });
            }
          }
        } catch (webhookError) {
          console.error("Could not ensure Asaas payment webhook events", webhookError);
        }
        return json({
          orderId: order.id, paymentId: payment.id, kind, billingType: "PIX",
          amount, status: "AWAITING_PAYMENT", paymentUrl: payment.invoiceUrl || null,
          pixCopyPaste: qr.payload, pixEncodedImage: qr.encodedImage,
          pixExpirationDate: qr.expirationDate || null,
          message: "PIX gerado. A ativação será automática após confirmação do Asaas.",
        });
      }
    }



    const checkoutPayload: Record<string, unknown> = {
      billingTypes: [billingType],
      chargeTypes: [recurring ? "RECURRENT" : "DETACHED"],
      minutesToExpire: 60,
      externalReference: order.id,
      callback: {
        successUrl: "https://girofacilbr.com.br/?pagamento=retorno",
        cancelUrl: "https://girofacilbr.com.br/?pagamento=cancelado",
        expiredUrl: "https://girofacilbr.com.br/?pagamento=expirado",
      },
      items: [{ name: itemName, description: itemDescription, quantity: 1, value: amount }],
    };
    if (recurring) {
      checkoutPayload.subscription = { cycle: "MONTHLY", nextDueDate: `${datePlusDays(3)} 12:00:00` };
    }

    const checkoutResponse = await fetch(`${apiUrl}/checkouts`, {
      method: "POST", headers, body: JSON.stringify(checkoutPayload),
    });
    const checkout = await checkoutResponse.json();
    if (!checkoutResponse.ok || !checkout.id) {
      await admin.from("payment_orders").update({ status: "FAILED" }).eq("id", order.id);
      const reason = checkout.errors?.[0]?.description || checkout.message || "O Asaas não conseguiu abrir o checkout.";
      throw new Error(reason);
    }

    // Atualiza de forma aditiva o webhook já cadastrado para receber Checkout e assinatura.
    let checkoutWebhookReady = false;
    try {
      const webhookUrl = `${supabaseUrl}/functions/v1/asaas-webhook`;
      const webhooksResponse = await fetch(`${apiUrl}/webhooks`, { headers });
      if (webhooksResponse.ok) {
        const webhooksBody = await webhooksResponse.json();
        const currentWebhook = (webhooksBody.data || []).find((item: any) => item.url === webhookUrl);
        if (currentWebhook?.id) {
          const events = [...new Set([
            ...(currentWebhook.events || []),
            "CHECKOUT_CREATED", "CHECKOUT_PAID", "CHECKOUT_CANCELED", "CHECKOUT_EXPIRED",
            "SUBSCRIPTION_CREATED", "SUBSCRIPTION_UPDATED", "SUBSCRIPTION_INACTIVATED", "SUBSCRIPTION_DELETED",
          ])];
          const updateWebhookResponse = await fetch(`${apiUrl}/webhooks/${currentWebhook.id}`, {
            method: "PUT", headers, body: JSON.stringify({ events }),
          });
          checkoutWebhookReady = updateWebhookResponse.ok;
          if (!updateWebhookResponse.ok) console.error("Could not add Checkout events to existing Asaas webhook", await updateWebhookResponse.text());
        }
      }
    } catch (webhookError) {
      console.error("Asaas Checkout webhook configuration check failed", webhookError);
    }
    if (!checkoutWebhookReady) {
      await admin.from("payment_orders").update({ status: "FAILED" }).eq("id", order.id);
      return json({ error: "O checkout foi preparado, mas o webhook do Asaas ainda não confirmou os eventos de pagamento. Nenhuma cobrança foi liberada. Verifique a configuração do webhook no Asaas e tente novamente." }, 503);
    }
    const checkoutBase = apiUrl.includes("sandbox") ? "https://sandbox.asaas.com" : "https://asaas.com";
    const checkoutUrl = checkout.link || `${checkoutBase}/checkoutSession/show?id=${encodeURIComponent(checkout.id)}`;
    const { error: checkoutOrderError } = await admin.from("payment_orders").update({
      asaas_checkout_id: checkout.id, payment_url: checkoutUrl, status: "AWAITING_PAYMENT",
      updated_at: new Date().toISOString(),
    }).eq("id", order.id);
    if (checkoutOrderError) throw new Error("Checkout criado, mas não foi possível salvar o link do pedido.");

    if (kind === "boost") {
      const { error } = await admin.from("ad_boosts").insert({
        order_id: order.id, user_id: user.id, listing_id: listingId, plan_code: planCode,
        duration_days: durationDays, amount, reach_multiplier: reachMultiplierForDailyBudget(dailyBudget || (amount / Math.max(1, durationDays)), durationDays), status: "awaiting_payment",
      });
      if (error) throw new Error("Checkout criado, mas não foi possível registrar o turbinamento.");
    }
    if (kind === "store") {
      const { error: storeError } = await admin.from("store_plans").insert({
        order_id: order.id, user_id: user.id, store_name: storeName, plan_code: planCode,
        amount, status: "awaiting_payment",
      });
      if (storeError) throw new Error("Checkout criado, mas não foi possível registrar o plano da loja.");
    }

    return json({
      orderId: order.id, checkoutId: checkout.id, checkoutUrl, paymentUrl: checkoutUrl,
      kind, billingType, amount, status: "AWAITING_PAYMENT",
      recurring, checkoutWebhookReady, dailyBudget: kind === "boost" ? (dailyBudget || amount / Math.max(1, durationDays)) : null, reachMultiplier: kind === "boost" ? reachMultiplierForDailyBudget(dailyBudget || amount / Math.max(1, durationDays), durationDays) : null, message: recurring
        ? "Checkout seguro aberto. A assinatura mensal será criada pelo Asaas após a conclusão do pagamento."
        : "Checkout PIX criado. O pagamento será confirmado pelo webhook do Asaas.",
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Erro inesperado ao criar pagamento.";
    console.error("Asaas payment creation error", message);
    if (/não pertence a este ambiente|does not belong to this environment/i.test(message)) {
      return json({
        code: "ASAAS_ENVIRONMENT_MISMATCH",
        error: "A chave do Asaas não corresponde ao ambiente configurado. A equipe precisa alinhar a chave e a URL (sandbox ou produção). Nenhuma cobrança deve ser repetida até essa conferência.",
      }, 503);
    }
    return json({ error: message }, 500);
  }
});
