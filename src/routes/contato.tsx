import { createFileRoute, Link } from '@tanstack/react-router';
import { Header } from '@/components/customer/Header';
import { Footer } from '@/components/customer/Footer';
import { CONTACT_URL, INSTAGRAM_URL, STORE_MAP_URL } from '@/lib/seo';

export const Route = createFileRoute('/contato')({
  head: () => ({
    meta: [
      { title: 'Atendimento e retirada em Santa Luzia | Saturno Embalagens' },
      { name: 'description', content: 'Fale com a Saturno Embalagens pelo WhatsApp ou e-mail. Saiba como retirar seu pedido na Rua Urupema, 150, em Santa Luzia, MG.' },
      { property: 'og:title', content: 'Atendimento e retirada | Saturno Embalagens' },
      { property: 'og:url', content: CONTACT_URL },
    ],
    links: [{ rel: 'canonical', href: CONTACT_URL }],
  }),
  component: ContactPage,
});

function ContactPage() {
  return (
    <div className="min-h-screen flex flex-col bg-background text-foreground">
      <Header showNav />
      <main className="mx-auto w-full max-w-5xl px-5 py-10 sm:py-16 flex-1">
        <h1 className="text-3xl font-bold tracking-tight sm:text-4xl">Atendimento e retirada</h1>
        <p className="mt-4 max-w-2xl text-base text-muted-foreground leading-relaxed">
          Precisa de ajuda para escolher uma embalagem, acompanhar um pedido ou visitar a Saturno Embalagens? Fale com nossa equipe.
        </p>
        <div className="mt-8 grid gap-5 md:grid-cols-2">
          <section className="rounded-2xl border border-border bg-card p-6 space-y-4">
            <h2 className="text-xl font-bold">Fale conosco</h2>
            <a href="https://wa.me/5531994838720" className="block rounded-xl bg-primary px-4 py-3 font-semibold text-primary-foreground">WhatsApp (31) 99483-8720</a>
            <a href="mailto:saturnoembalagens@yahoo.com.br" className="block break-all text-sm underline underline-offset-4">saturnoembalagens@yahoo.com.br</a>
            <a href={INSTAGRAM_URL} target="_blank" rel="noopener noreferrer" className="block text-sm underline underline-offset-4">Instagram @saturnoembalagens</a>
            <p className="text-sm text-muted-foreground">Para horários de atendimento e visitas, confirme com nossa equipe antes de sair.</p>
          </section>
          <section className="rounded-2xl border border-border bg-card p-6 space-y-4">
            <h2 className="text-xl font-bold">Nossa loja em Santa Luzia</h2>
            <address className="not-italic leading-7">
              Rua Urupema, 150<br />
              São Cosme de Baixo, Santa Luzia – MG<br />
              CEP 33130-140
            </address>
            <a href={STORE_MAP_URL} target="_blank" rel="noopener noreferrer" className="inline-flex rounded-xl border border-border px-4 py-3 font-semibold hover:underline">Como chegar pelo Google Maps</a>
          </section>
        </div>
        <section className="mt-8 space-y-3">
          <h2 className="text-xl font-bold">Entrega e retirada de pedidos</h2>
          <p className="text-muted-foreground leading-relaxed">Escolha a retirada na finalização da compra e aguarde a confirmação de que o pedido está pronto. Se preferir receber em casa, consulte o frete para endereços a até 80 km de rota da loja.</p>
          <div className="flex flex-wrap gap-4">
            <Link to="/catalog" className="font-semibold underline underline-offset-4">Ver catálogo de produtos</Link>
            <Link to="/politicas" className="font-semibold underline underline-offset-4">Informações sobre compras e devoluções</Link>
          </div>
        </section>
      </main>
      <Footer />
    </div>
  );
}
