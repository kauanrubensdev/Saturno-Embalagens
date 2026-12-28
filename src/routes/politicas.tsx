import { createFileRoute } from '@tanstack/react-router';
import { Header } from '@/components/customer/Header';
import { Footer } from '@/components/customer/Footer';

export const Route = createFileRoute('/politicas')({
  head: () => ({
    meta: [
      { title: 'Compras, devoluções e privacidade | Saturno Embalagens' },
      { name: 'description', content: 'Consulte as condições de compra, veja como pedir uma devolução e saiba como a Saturno Embalagens trata seus dados.' },
    ],
    links: [{ rel: 'canonical', href: 'https://www.saturnoembalagens.com.br/politicas' }],
  }),
  component: Policies,
});

const sections = [
  ['compras', 'Termos de compra'],
  ['trocas', 'Trocas e devoluções'],
  ['privacidade', 'Privacidade'],
  ['atendimento', 'Atendimento'],
] as const;

function Policies() {
  return (
    <>
      <Header />
      <main className="mx-auto max-w-3xl px-5 py-10 sm:py-16 text-foreground">
        <h1 className="text-3xl font-bold tracking-tight sm:text-4xl">Informações para sua compra</h1>
        <nav aria-label="Nesta página" className="mt-6 flex flex-wrap gap-2">
          {sections.map(([id, label]) => (
            <a key={id} href={'#' + id} className="inline-flex min-h-11 items-center rounded-xl border border-border bg-card px-4 text-sm font-semibold hover:underline">{label}</a>
          ))}
        </nav>
        <div className="divide-y divide-border leading-7 [&_section]:scroll-mt-28 [&_section]:space-y-4 [&_section]:py-8 [&_h2]:text-2xl [&_h2]:font-bold [&_a]:underline [&_a]:underline-offset-4">
          <section id="compras">
            <h2>Termos de compra</h2>
            <p>Confira na descrição quantas unidades vêm em cada pacote. Escolha a opção desejada e revise as medidas, a quantidade de pacotes e o preço antes de concluir a compra.</p>
            <p>A entrega própria está disponível para endereços a até 80 km de rota da loja, com frete calculado por quilômetro. Para distâncias maiores, escolha a retirada presencial. O frete na página do produto é uma estimativa. Na finalização, confira o endereço, a distância da rota, o frete e o total. Se a cotação vencer, recalcule antes de confirmar. Para retirar na loja, escolha a retirada e aguarde a confirmação de que o pedido está pronto.</p>
            <p>Você pode corrigir os itens no carrinho e revisar o endereço e a forma de pagamento antes de confirmar. O registro do pedido e a aprovação do pagamento são etapas distintas. Acompanhe a situação em <a href="/account">Minha conta</a>.</p>
          </section>
          <section id="trocas">
            <h2>Trocas e devoluções</h2>
            <p><strong>Arrependimento.</strong> Nas compras de consumo feitas pela internet, você pode desistir sem precisar justificar em até 7 dias corridos do recebimento do produto. Também pode pedir o cancelamento antes da entrega.</p>
            <p>Comunique a desistência pelo <a href="#atendimento">atendimento</a>. Se possível, informe o número do pedido. A loja deve confirmar imediatamente o recebimento do pedido de desistência e orientar a devolução sem custo. Você tem direito à restituição integral dos valores pagos, incluindo o frete, com atualização monetária. Quando aplicável, a loja deve comunicar imediatamente a instituição de pagamento para impedir o lançamento ou solicitar o estorno.</p>
            <p><strong>Produto incorreto ou com problema.</strong> Descreva o ocorrido. Se o produto não corresponder à oferta, você pode exigir seu cumprimento, aceitar um equivalente ou rescindir a compra com restituição, conforme o Código de Defesa do Consumidor.</p>
            <p>Para reclamar de vícios aparentes, o prazo legal é de 30 dias para produtos não duráveis e 90 dias para duráveis, contados da entrega. Se o vício estiver oculto, o prazo começa quando o problema ficar evidente. Em regra, se o vício não for resolvido em até 30 dias, você pode escolher substituição, restituição ou abatimento proporcional. A lei prevê situações em que a escolha pode ser imediata.</p>
            <a className="inline-block py-2 font-semibold" href="mailto:saturnoembalagens@yahoo.com.br?subject=Troca%20ou%20devolu%C3%A7%C3%A3o">Solicitar troca ou devolução por e-mail</a>
          </section>
          <section id="privacidade">
            <h2>Política de privacidade</h2>
            <p>A Saturno Embalagens é responsável pelo tratamento dos dados da loja. Usamos nome, telefone, e-mail, endereço, informações do pedido e, quando necessário, CPF ou CNPJ para cadastrar sua conta, calcular o frete, processar a compra, entregar e prestar atendimento.</p>
            <p>Esses usos permitem atender seu pedido antes e durante a contratação. Também podemos conservar registros para cumprir obrigações legais e fiscais e exercer direitos. Dados técnicos de acesso e sessão ajudam a manter a conta conectada, proteger o serviço e prevenir fraudes.</p>
            <p>Conforme o serviço escolhido, compartilhamos os dados necessários com fornecedores de hospedagem e autenticação, processamento de pagamentos, e-mail, mapas e entrega. A loja utiliza Vercel e Supabase. TomTom e Geoapify podem receber o endereço ou as coordenadas para calcular a rota. Stripe e AbacatePay podem processar pagamentos. Alguns fornecedores tratam dados fora do Brasil, inclusive nos Estados Unidos.</p>
            <p>O navegador pode armazenar dados de sessão, preferências e informações de compra. Em dispositivos compartilhados, saia da conta após o uso. Ao abrir o WhatsApp, você também utiliza um serviço sujeito às regras de privacidade do próprio fornecedor.</p>
            <p>Conservamos os dados pelo tempo necessário a essas finalidades e aos prazos legais aplicáveis. Você pode solicitar confirmação de tratamento, acesso, correção, informações sobre compartilhamento, portabilidade e, nas hipóteses legais, bloqueio, anonimização ou exclusão. Quando o tratamento depender de consentimento, você pode revogá-lo.</p>
            <p>Use os canais abaixo para exercer seus direitos. Podemos confirmar sua identidade para proteger seus dados. Você também pode apresentar uma petição à <a href="https://www.gov.br/anpd/pt-br">ANPD</a>.</p>
          </section>
          <section id="atendimento">
            <h2>Atendimento</h2>
            <p>Para dúvidas, cancelamentos, devoluções e solicitações de privacidade, escolha um dos canais. Nunca envie senhas, códigos de verificação ou números completos de cartão.</p>
            <div className="flex flex-wrap gap-3">
              <a className="rounded-xl bg-card border border-border px-4 py-3 font-semibold" href="https://wa.me/5531994838720">WhatsApp (31) 99483-8720</a>
              <a className="min-w-0 break-words rounded-xl bg-card border border-border px-4 py-3 font-semibold" href="mailto:saturnoembalagens@yahoo.com.br">saturnoembalagens@yahoo.com.br</a>
            </div>
            <address className="not-italic text-sm leading-6">
              Saturno Embalagens · 50.288.867 RENATO SANTOS DA SILVA<br />
              CNPJ 50.288.867/0001-62<br />
              Retirada na Rua Urupema, 150, São Cosme de Baixo, Santa Luzia, MG, CEP 33130-140
            </address>
          </section>
        </div>
      </main>
      <Footer />
    </>
  );
}
