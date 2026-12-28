import { useState, type FormEvent } from 'react';
import { ChevronDown, LoaderCircle, MapPin, Truck } from 'lucide-react';
import { supabase } from '@/integrations/supabase/client';

type Estimate = { location: string; shipping_cost: number; distance_meters: number };
const money = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const messages: Record<string, string> = {
  INVALID: 'Confira o CEP e o número do imóvel.',
  CEP_UNKNOWN: 'CEP não encontrado. Confira os oito dígitos.',
  CEP_GENERIC: 'Esse CEP não identifica a rua. Informe o endereço completo no checkout.',
  ADDRESS_NOT_FOUND: 'Não localizamos esse imóvel. Confira o número e o CEP ou use o endereço completo no checkout.',
  OUTSIDE_DELIVERY_AREA: 'Entregamos em até 80 km de rota. Você ainda pode retirar seu pedido na loja.',
  DELIVERY_DISABLED: 'A entrega está indisponível no momento.',
  RATE_LIMIT: 'Muitas consultas. Aguarde um minuto e tente novamente.',
};
const unavailable = 'Não foi possível estimar o frete agora. Tente novamente em instantes.';

export function ProductShipping() {
  const [cep, setCep] = useState('');
  const [number, setNumber] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [estimate, setEstimate] = useState<Estimate | null>(null);

  function reset() {
    setError('');
    setEstimate(null);
  }

  async function calculate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    reset();
    const digits = cep.replace(/\D/g, '');
    if (digits.length !== 8 || !/^[1-9]\d{0,6}[A-Z]?$/.test(number.trim())) {
      setError('Informe os oito dígitos do CEP e o número do imóvel.');
      return;
    }
    setPending(true);
    try {
      const { data, error: failure } = await supabase.functions.invoke<Estimate>('estimate-shipping', {
        body: { cep: digits, number: number.trim() },
      });
      if (failure) {
        const details = await failure.context?.json?.();
        setError(messages[details?.code] ?? unavailable);
      } else if (data && typeof data.location === 'string' && data.location &&
        Number.isFinite(data.shipping_cost) && data.shipping_cost >= 0 &&
        Number.isFinite(data.distance_meters) && data.distance_meters >= 0) {
        setEstimate(data);
      } else {
        setError(unavailable);
      }
    } catch {
      setError(unavailable);
    } finally {
      setPending(false);
    }
  }

  const input = 'w-full min-w-0 rounded-lg border border-border bg-background px-3 h-11 text-base text-foreground outline-none focus:ring-2 focus:ring-primary disabled:opacity-60';
  return (
    <details open className="group mt-5 rounded-xl border border-border bg-card text-foreground">
      <summary className="flex cursor-pointer list-none items-center gap-3 p-4 [&::-webkit-details-marker]:hidden">
        <Truck aria-hidden className="size-5 shrink-0 text-primary" />
        <span className="flex-1 text-sm font-semibold">Calcule o frete</span>
        <ChevronDown aria-hidden className="size-4 transition-transform group-open:rotate-180" />
      </summary>
      <div className="px-4 pb-4">
        <form onSubmit={calculate} className="grid grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)] items-end gap-2 sm:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)_auto]">
          <label className="grid min-w-0 gap-1 text-xs font-medium">CEP
            <input className={input} placeholder="00000-000" inputMode="numeric" autoComplete="postal-code"
              value={cep} disabled={pending} required onChange={e => {
                reset();
                setCep(e.target.value.replace(/\D/g, '').slice(0, 8).replace(/^(\d{5})(\d+)/, '$1-$2'));
              }} />
          </label>
          <label className="grid min-w-0 gap-1 text-xs font-medium">Número
            <input className={input} autoCapitalize="characters" placeholder="Ex. 130" maxLength={8} value={number}
              disabled={pending} required onChange={e => { reset(); setNumber(e.target.value.toUpperCase()); }} />
          </label>
          <button type="submit" disabled={pending}
            className="col-span-2 flex h-11 items-center justify-center gap-2 rounded-lg bg-primary px-4 text-sm font-bold text-[color:var(--store-ink)] hover:opacity-90 disabled:opacity-70 sm:col-span-1">
            {pending && <LoaderCircle aria-hidden className="size-4 animate-spin" />}
            {pending ? 'Calculando…' : 'Calcular frete'}
          </button>
        </form>
        <div aria-live="polite" aria-busy={pending}>
          {error && <p className="mt-3 text-sm font-medium">{error}</p>}
          {estimate && (
            <div className="mt-3 rounded-lg bg-muted p-3 text-sm">
              <p className="flex flex-wrap items-center justify-between gap-1 font-semibold">
                Frete estimado
                <strong className="text-base text-primary">{money.format(estimate.shipping_cost)}</strong>
              </p>
              <p className="mt-1 break-words text-xs">{estimate.location}</p>
              <p className="mt-1 text-xs text-muted-foreground">
                {(estimate.distance_meters / 1000).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} km · Valor final na etapa de entrega.
              </p>
            </div>
          )}
        </div>
        <p className="mt-3 flex items-center gap-2 text-xs text-muted-foreground">
          <MapPin aria-hidden className="size-4 shrink-0 text-primary" /> Entrega até 80 km de rota ou retirada na loja em Santa Luzia/MG
        </p>
      </div>
    </details>
  );
}
