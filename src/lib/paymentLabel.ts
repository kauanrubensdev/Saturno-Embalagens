export function cashLabel(delivery?: string | null): string {
  if (delivery === 'pickup') return 'Dinheiro na retirada';
  if (delivery === 'delivery') return 'Dinheiro na entrega';
  return 'Dinheiro';
}

export function paymentLabel(
  labels: Readonly<Record<string, string>>,
  method: string | null | undefined,
  delivery?: string | null,
): string {
  if (method === 'cash_on_delivery') return cashLabel(delivery);
  return method ? labels[method] ?? method : 'Não informado';
}
