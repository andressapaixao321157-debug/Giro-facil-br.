-- Consolidate equivalent permissive UPDATE policies without widening access.
-- The USING predicates remain limited to listing owners/admins and chat participants.
DROP POLICY IF EXISTS anuncios_admin_moderate ON public.anuncios;
DROP POLICY IF EXISTS anuncios_owner_update_basic ON public.anuncios;
CREATE POLICY anuncios_admin_or_owner_update
ON public.anuncios
FOR UPDATE
TO authenticated
USING (
  usuario_id = (SELECT auth.uid())
  OR EXISTS (
    SELECT 1 FROM public.perfis p
    WHERE p.id = (SELECT auth.uid()) AND p.papel = 'admin'
  )
)
WITH CHECK (
  usuario_id = (SELECT auth.uid())
  OR EXISTS (
    SELECT 1 FROM public.perfis p
    WHERE p.id = (SELECT auth.uid()) AND p.papel = 'admin'
  )
);

DROP POLICY IF EXISTS mensagens_destinatario_mark_delivered ON public.mensagens;
DROP POLICY IF EXISTS mensagens_destinatario_mark_read ON public.mensagens;
CREATE POLICY mensagens_destinatario_update_receipts
ON public.mensagens
FOR UPDATE
TO authenticated
USING (
  remetente_id <> (SELECT auth.uid())
  AND EXISTS (
    SELECT 1 FROM public.conversas c
    WHERE c.id = mensagens.conversa_id
      AND ((SELECT auth.uid()) = c.comprador_id OR (SELECT auth.uid()) = c.vendedor_id)
  )
)
WITH CHECK (
  remetente_id <> (SELECT auth.uid())
  AND (entregue_em IS NOT NULL OR lida_em IS NOT NULL)
  AND EXISTS (
    SELECT 1 FROM public.conversas c
    WHERE c.id = mensagens.conversa_id
      AND ((SELECT auth.uid()) = c.comprador_id OR (SELECT auth.uid()) = c.vendedor_id)
  )
);
