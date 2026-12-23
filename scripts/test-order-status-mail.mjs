import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesOrderStage, isValidEmailType } from '../supabase/functions/send-order-email/types.ts';
import { renderEmailTemplate } from '../supabase/functions/send-order-email/templates.ts';

for (const [type, stage, mode, title] of [
  ['order_confirmed','confirmed','pickup','confirmado'],
  ['preparing','preparing','pickup','em separação'],
  ['ready_for_pickup','shipped','pickup','pronto para retirada'],
  ['shipped','shipped','delivery','saiu para entrega'],
  ['delivered','delivered','delivery','entregue'],
  ['cancelled','cancelled','pickup','cancelado'],
]) {
  test(type, () => {
    assert.ok(isValidEmailType(type));
    assert.ok(matchesOrderStage(type, stage, mode));
    assert.equal(matchesOrderStage(type, 'pending', mode), false);
    if (stage !== 'cancelled') assert.equal(matchesOrderStage(type, 'cancelled', mode), false);
    if (stage === 'shipped') assert.equal(matchesOrderStage(type, stage, mode === 'pickup' ? 'delivery' : 'pickup'), false);
    const { subject, html } = renderEmailTemplate({
      order: { status: stage, payment_method: 'cash_on_delivery', delivery_type: mode,
        pickup_address: 'Rua Teste', subtotal: 10, shipping_cost: 0, total: 10 },
      customerName: 'Teste', items: [], address: null, emailType: type,
      shortOrderId: 'ABC12345', formattedDate: '23/12/2026'
    });
    assert.ok(subject.includes(title) && subject.includes('ABC12345'));
    assert.ok(!html.includes('Pagamento Aprovado'));
  });
}
test('ignora avisos vencidos', () => {
  assert.equal(matchesOrderStage('order_created', 'cancelled', 'pickup'), false);
  assert.equal(matchesOrderStage('preparing', 'shipped', 'delivery'), false);
  assert.equal(matchesOrderStage('order_confirmed', 'preparing', 'pickup'), false);
});
