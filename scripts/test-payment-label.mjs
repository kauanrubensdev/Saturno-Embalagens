import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cashLabel, paymentLabel } from '../src/lib/paymentLabel.ts';

const methods = { pix: 'PIX', credit_card: 'Cartão' };
test('dinheiro acompanha a modalidade em todos os resumos', () => {
  for (const [mode, expected] of [['pickup', 'Dinheiro na retirada'], ['delivery', 'Dinheiro na entrega']]) {
    assert.equal(cashLabel(mode), expected);
    assert.equal(paymentLabel(methods, 'cash_on_delivery', mode), expected);
  }
});
test('não presume entrega nem dinheiro sem dados', () => {
  assert.equal(cashLabel(null), 'Dinheiro');
  assert.equal(paymentLabel(methods, null, 'pickup'), 'Não informado');
});
test('preserva rótulos de outros métodos', () => {
  assert.equal(paymentLabel(methods, 'pix', 'pickup'), 'PIX');
  assert.equal(paymentLabel(methods, 'credit_card', 'delivery'), 'Cartão');
});
