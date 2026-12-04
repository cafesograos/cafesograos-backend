// Catálogo de produtos — fonte única de verdade (preço, nome, peso).
// Servido ao frontend via GET /api/produtos e usado para validar o preço
// real de cada item em /api/create-preference (nunca confiamos no preço
// que o cliente manda). Campos "_en"/"_es" são só pra exibição (o site
// troca de idioma no navegador) — preço, peso e id continuam únicos.
// Filtros da vitrine são por tipo de produto (igual referência da Baggio:
// Café, Kits, Acessórios) -- "categorias" em cada item abaixo tem só 1
// valor agora, cada produto pertence a um tipo só.
const CATEGORIES = [
  { id: 'tradicional', nome: 'Tradicional', nome_en: 'Traditional', nome_es: 'Tradicional', nome_fr: 'Traditionnel', nome_zh: '传统' },
  { id: 'especial', nome: 'Especial', nome_en: 'Specialty', nome_es: 'Especial', nome_fr: 'Spécial', nome_zh: '特级' },
  { id: 'kits', nome: 'Kits', nome_en: 'Kits', nome_es: 'Kits', nome_fr: 'Kits', nome_zh: '套装' },
  { id: 'sache', nome: 'Sachê individual', nome_en: 'Individual Sachet', nome_es: 'Sobre individual', nome_fr: 'Sachet individuel', nome_zh: '独立包装' },
  { id: 'acessorios', nome: 'Acessórios', nome_en: 'Accessories', nome_es: 'Accesorios', nome_fr: 'Accessoires', nome_zh: '配件' }
];

const PRODUCTS = [
  {
    // pesoGramas estimado (proporcional ao 500g, que é 550g com embalagem)
    // — ajustar quando o dono pesar o pacote de verdade.
    id: 'cafe-tradicional-250-moido',
    intensidade: 8, // escala 1-10 (torra encorpada, forte e constante)
    nome: 'Café Tradicional 250g',
    nome_en: 'Traditional Coffee 250g',
    nome_es: 'Café Tradicional 250g',
    nome_fr: 'Café Traditionnel 250g',
    nome_zh: '传统咖啡 250g',
    descricao: 'O parceiro do seu dia a dia, em versão compacta pra experimentar ou levar no dia a dia: torra encorpada, para um café forte e constante, sem perder a qualidade. 100% arábica, moído. 250g.',
    descricao_en: 'Your everyday companion, in a compact size to try out or carry around: a full-bodied roast for a strong, consistent coffee without sacrificing quality. 100% arabica, ground. 250g.',
    descricao_es: 'El compañero de tu día a día, en versión compacta para probar o llevar contigo: tueste con cuerpo, para un café fuerte y constante, sin perder calidad. 100% arábica, molido. 250g.',
    descricao_fr: 'Le compagnon de votre quotidien, en format compact à essayer ou à emporter : torréfaction corsée, pour un café fort et constant, sans perdre en qualité. 100% arabica, moulu. 250g.',
    descricao_zh: '您日常生活的伙伴，小巧装便于尝试或携带：浓郁醇厚的烘焙，带来强劲稳定的口感，品质毫不妥协。100%阿拉比卡，研磨咖啡。250g。',
    preco: 18.99,
    precoOriginal: 22.00,
    categorias: ['tradicional'],
    pesoGramas: 280,
    pesoExibicaoGramas: 250, // peso liquido anunciado (pesoGramas acima inclui embalagem, e e so pra frete)
    img: 'assets/produto-tradicional-250.jpg',
    imgs: ['assets/produto-tradicional-250.jpg']
  },
  {
    id: 'cafe-tradicional-250-moido-copo',
    intensidade: 8, // escala 1-10 (torra encorpada, forte e constante)
    nome: 'Café Tradicional 250g + Copo',
    nome_en: 'Traditional Coffee 250g + Cup',
    nome_es: 'Café Tradicional 250g + Vaso',
    nome_fr: 'Café Traditionnel 250g + Tasse',
    nome_zh: '传统咖啡250g + 咖啡杯',
    descricao: 'O café do dia a dia já com o copo pra levar ele junto: Café Tradicional 250g moído + copo Café Só Grãos de 350ml. Torra encorpada, café forte e constante, sem perder a qualidade. 100% arábica.',
    descricao_en: 'Your everyday coffee with the cup to take it along: Traditional Coffee 250g ground + Café Só Grãos 350ml cup. Full-bodied roast for a strong, consistent coffee without sacrificing quality. 100% arabica.',
    descricao_es: 'El café del día a día ya con el vaso para llevarlo contigo: Café Tradicional 250g molido + vaso Café Só Grãos de 350ml. Tueste con cuerpo, para un café fuerte y constante, sin perder calidad. 100% arábica.',
    descricao_fr: 'Le café du quotidien avec la tasse pour l\'emporter : Café Traditionnel 250g moulu + tasse Café Só Grãos de 350ml. Torréfaction corsée, pour un café fort et constant, sans perdre en qualité. 100% arabica.',
    descricao_zh: '日常咖啡搭配随行杯：传统咖啡250g研磨咖啡 + Café Só Grãos 350ml杯子。浓郁醇厚的烘焙，带来强劲稳定的口感，品质毫不妥协。100%阿拉比卡。',
    preco: 28.99,
    precoOriginal: 39.00,
    categorias: ['kits'],
    badge: 'Kit',
    pesoGramas: 400,
    pesoExibicaoGramas: 250, // peso liquido anunciado (pesoGramas acima inclui embalagem, e e so pra frete)
    img: 'assets/produto-tradicional-250-copo.jpg',
    imgs: ['assets/produto-tradicional-250-copo.jpg']
  },
  {
    // Nunca chamar de "térmico" (nome, descrição ou badge) -- o copo não tem
    // isolamento térmico de verdade, só o id interno ficou com esse nome (não
    // é exibido pro cliente, por isso não precisa mudar).
    id: 'copo-termico-350',
    nome: 'Copo Café Só Grãos 350ml',
    nome_en: 'Café Só Grãos 350ml Cup',
    nome_es: 'Vaso Café Só Grãos 350ml',
    nome_fr: 'Tasse Café Só Grãos 350ml',
    nome_zh: 'Café Só Grãos 350ml杯子',
    descricao: 'Copo Café Só Grãos, 350ml — prático pra levar seu café pra qualquer lugar. Vendido avulso, 1 unidade.',
    descricao_en: 'Café Só Grãos cup, 350ml — practical for taking your coffee anywhere. Sold individually, 1 unit.',
    descricao_es: 'Vaso Café Só Grãos, 350ml — práctico para llevar tu café a cualquier lugar. Vendido por separado, 1 unidad.',
    descricao_fr: 'Tasse Café Só Grãos, 350ml — pratique pour emporter votre café partout. Vendue à l\'unité.',
    descricao_zh: 'Café Só Grãos杯子，350ml，方便随时随地享用咖啡。单独销售，1个。',
    preco: 25.99,
    precoOriginal: 34.99,
    categorias: ['acessorios'],
    pesoGramas: 30,
    img: 'assets/produto-copo-350.jpg',
    imgs: ['assets/produto-copo-350.jpg']
  },
  {
    id: 'cafe-tradicional-500-moido',
    intensidade: 8, // escala 1-10 (torra encorpada, forte e constante)
    nome: 'Café Tradicional 500g',
    nome_en: 'Traditional Coffee 500g',
    nome_es: 'Café Tradicional 500g',
    nome_fr: 'Café Traditionnel 500g',
    nome_zh: '传统咖啡 500g',
    descricao: 'O parceiro do seu dia a dia: torra encorpada, para um café forte e constante, sem perder a qualidade. 100% arábica, moído. 500g.',
    descricao_en: 'Your everyday companion: a full-bodied roast for a strong, consistent coffee without sacrificing quality. 100% arabica, ground. 500g.',
    descricao_es: 'El compañero de tu día a día: tueste con cuerpo, para un café fuerte y constante, sin perder calidad. 100% arábica, molido. 500g.',
    descricao_fr: 'Le compagnon de votre quotidien : torréfaction corsée, pour un café fort et constant, sans perdre en qualité. 100% arabica, moulu. 500g.',
    descricao_zh: '您日常生活的伙伴：浓郁醇厚的烘焙，带来强劲稳定的口感，品质毫不妥协。100%阿拉比卡，研磨咖啡。500g。',
    preco: 32.00,
    precoOriginal: 33.00,
    categorias: ['tradicional'],
    pesoGramas: 550,
    pesoExibicaoGramas: 500, // peso liquido anunciado (pesoGramas acima inclui embalagem, e e so pra frete)
    img: 'assets/produto-tradicional-500.jpg',
    imgs: ['assets/produto-tradicional-500.jpg']
  },
  {
    id: 'cafe-tradicional-1kg-moido',
    intensidade: 8, // escala 1-10 (torra encorpada, forte e constante)
    nome: 'Café Tradicional 1kg',
    nome_en: 'Traditional Coffee 1kg',
    nome_es: 'Café Tradicional 1kg',
    nome_fr: 'Café Traditionnel 1kg',
    nome_zh: '传统咖啡 1kg',
    descricao: 'O parceiro do seu dia a dia: torra encorpada, para um café forte e constante, sem perder a qualidade. 100% arábica, moído. 1kg.',
    descricao_en: 'Your everyday companion: a full-bodied roast for a strong, consistent coffee without sacrificing quality. 100% arabica, ground. 1kg.',
    descricao_es: 'El compañero de tu día a día: tueste con cuerpo, para un café fuerte y constante, sin perder calidad. 100% arábica, molido. 1kg.',
    descricao_fr: 'Le compagnon de votre quotidien : torréfaction corsée, pour un café fort et constant, sans perdre en qualité. 100% arabica, moulu. 1kg.',
    descricao_zh: '您日常生活的伙伴：浓郁醇厚的烘焙，带来强劲稳定的口感，品质毫不妥协。100%阿拉比卡，研磨咖啡。1kg。',
    preco: 64.00,
    precoOriginal: 66.00,
    categorias: ['tradicional'],
    pesoGramas: 1050,
    pesoExibicaoGramas: 1000, // peso liquido anunciado (pesoGramas acima inclui embalagem, e e so pra frete)
    img: 'assets/produto-tradicional-500.jpg',
    imgs: ['assets/produto-tradicional-500.jpg']
  },
  {
    id: 'cafe-especial-500-grao',
    intensidade: 6, // escala 1-10 (acidez media baixa, corpo medio alto, mais equilibrado)
    nome: 'Café Especial 500g: Grãos',
    nome_en: 'Specialty Coffee 500g: Whole Beans',
    nome_es: 'Café Especial 500g: En Grano',
    nome_fr: 'Café Spécial 500g: En Grains',
    nome_zh: '特级咖啡 500g：咖啡豆',
    descricao: 'Nosso café mais sofisticado: 84 pontos na escala SCA, avaliado pela Coopercitrus. Aroma de caramelo, chocolate e nozes, com sabor de chocolate ao leite, caramelo e nozes. Acidez média baixa, corpo médio alto e finalização média alta. 100% arábica, em grãos. 500g.',
    descricao_en: 'Our most sophisticated coffee: 84 points on the SCA scale, rated by Coopercitrus. Aroma of caramel, chocolate and nuts, with a flavor of milk chocolate, caramel and nuts. Medium-low acidity, medium-high body and medium-high finish. 100% arabica, whole beans. 500g.',
    descricao_es: 'Nuestro café más sofisticado: 84 puntos en la escala SCA, evaluado por Coopercitrus. Aroma a caramelo, chocolate y nueces, con sabor a chocolate con leche, caramelo y nueces. Acidez media baja, cuerpo medio alto y final medio alto. 100% arábica, en grano. 500g.',
    descricao_fr: 'Notre café le plus sophistiqué : 84 points sur l’échelle SCA, évalué par la Coopercitrus. Arômes de caramel, chocolat et noix, avec une saveur de chocolat au lait, caramel et noix. Acidité moyenne-faible, corps moyen-élevé et une finale moyenne-élevée. 100% arabica, en grains. 500g.',
    descricao_zh: '我们最精致的咖啡：SCA评分体系84分，经Coopercitrus合作社评定。香气带有焦糖、巧克力与坚果的气息，口感呈现牛奶巧克力、焦糖与坚果风味。酸度中低，醇厚度中高，余韵绵长浓郁。100%阿拉比卡，咖啡豆。500g。',
    preco: 55.00,
    precoOriginal: 60.00,
    categorias: ['especial'],
    badge: '84 SCA',
    pesoGramas: 550,
    pesoExibicaoGramas: 500, // peso liquido anunciado (pesoGramas acima inclui embalagem, e e so pra frete)
    img: 'assets/produto-especial-500.jpg',
    imgs: ['assets/produto-especial-500.jpg', 'assets/laudo-cafe-especial.jpg']
  },
  {
    id: 'cafe-especial-1kg-grao',
    intensidade: 6, // escala 1-10 (acidez media baixa, corpo medio alto, mais equilibrado)
    nome: 'Café Especial 1kg: Grãos',
    nome_en: 'Specialty Coffee 1kg: Whole Beans',
    nome_es: 'Café Especial 1kg: En Grano',
    nome_fr: 'Café Spécial 1kg: En Grains',
    nome_zh: '特级咖啡 1kg：咖啡豆',
    descricao: 'Nosso café mais sofisticado: 84 pontos na escala SCA, avaliado pela Coopercitrus. Aroma de caramelo, chocolate e nozes, com sabor de chocolate ao leite, caramelo e nozes. Acidez média baixa, corpo médio alto e finalização média alta. 100% arábica, em grãos. 1kg.',
    descricao_en: 'Our most sophisticated coffee: 84 points on the SCA scale, rated by Coopercitrus. Aroma of caramel, chocolate and nuts, with a flavor of milk chocolate, caramel and nuts. Medium-low acidity, medium-high body and medium-high finish. 100% arabica, whole beans. 1kg.',
    descricao_es: 'Nuestro café más sofisticado: 84 puntos en la escala SCA, evaluado por Coopercitrus. Aroma a caramelo, chocolate y nueces, con sabor a chocolate con leche, caramelo y nueces. Acidez media baja, cuerpo medio alto y final medio alto. 100% arábica, en grano. 1kg.',
    descricao_fr: 'Notre café le plus sophistiqué : 84 points sur l’échelle SCA, évalué par la Coopercitrus. Arômes de caramel, chocolat et noix, avec une saveur de chocolat au lait, caramel et noix. Acidité moyenne-faible, corps moyen-élevé et une finale moyenne-élevée. 100% arabica, en grains. 1kg.',
    descricao_zh: '我们最精致的咖啡：SCA评分体系84分，经Coopercitrus合作社评定。香气带有焦糖、巧克力与坚果的气息，口感呈现牛奶巧克力、焦糖与坚果风味。酸度中低，醇厚度中高，余韵绵长浓郁。100%阿拉比卡，咖啡豆。1kg。',
    preco: 110.00,
    precoOriginal: 120.00,
    categorias: ['especial'],
    badge: '84 SCA',
    pesoGramas: 1050,
    pesoExibicaoGramas: 1000, // peso liquido anunciado (pesoGramas acima inclui embalagem, e e so pra frete)
    img: 'assets/produto-especial-500.jpg',
    imgs: ['assets/produto-especial-500.jpg', 'assets/laudo-cafe-especial.jpg']
  },
  {
    id: 'cafe-especial-500-moido',
    intensidade: 6, // escala 1-10 (acidez media baixa, corpo medio alto, mais equilibrado)
    nome: 'Café Especial 500g: Moído',
    nome_en: 'Specialty Coffee 500g: Ground',
    nome_es: 'Café Especial 500g: Molido',
    nome_fr: 'Café Spécial 500g: Moulu',
    nome_zh: '特级咖啡 500g：研磨',
    descricao: 'Nosso café mais sofisticado: 84 pontos na escala SCA, avaliado pela Coopercitrus. Aroma de caramelo, chocolate e nozes, com sabor de chocolate ao leite, caramelo e nozes. Acidez média baixa, corpo médio alto e finalização média alta. 100% arábica, moído. 500g.',
    descricao_en: 'Our most sophisticated coffee: 84 points on the SCA scale, rated by Coopercitrus. Aroma of caramel, chocolate and nuts, with a flavor of milk chocolate, caramel and nuts. Medium-low acidity, medium-high body and medium-high finish. 100% arabica, ground. 500g.',
    descricao_es: 'Nuestro café más sofisticado: 84 puntos en la escala SCA, evaluado por Coopercitrus. Aroma a caramelo, chocolate y nueces, con sabor a chocolate con leche, caramelo y nueces. Acidez media baja, cuerpo medio alto y final medio alto. 100% arábica, molido. 500g.',
    descricao_fr: 'Notre café le plus sophistiqué : 84 points sur l’échelle SCA, évalué par la Coopercitrus. Arômes de caramel, chocolat et noix, avec une saveur de chocolat au lait, caramel et noix. Acidité moyenne-faible, corps moyen-élevé et une finale moyenne-élevée. 100% arabica, moulu. 500g.',
    descricao_zh: '我们最精致的咖啡：SCA评分体系84分，经Coopercitrus合作社评定。香气带有焦糖、巧克力与坚果的气息，口感呈现牛奶巧克力、焦糖与坚果风味。酸度中低，醇厚度中高，余韵绵长浓郁。100%阿拉比卡，研磨咖啡。500g。',
    preco: 45.00,
    precoOriginal: 60.00,
    categorias: ['especial'],
    badge: '84 SCA',
    pesoGramas: 550,
    pesoExibicaoGramas: 500, // peso liquido anunciado (pesoGramas acima inclui embalagem, e e so pra frete)
    img: 'assets/produto-especial-500.jpg',
    imgs: ['assets/produto-especial-500.jpg', 'assets/laudo-cafe-especial.jpg']
  },
  {
    id: 'cafe-especial-1kg-moido',
    intensidade: 6, // escala 1-10 (acidez media baixa, corpo medio alto, mais equilibrado)
    nome: 'Café Especial 1kg: Moído',
    nome_en: 'Specialty Coffee 1kg: Ground',
    nome_es: 'Café Especial 1kg: Molido',
    nome_fr: 'Café Spécial 1kg: Moulu',
    nome_zh: '特级咖啡 1kg：研磨',
    descricao: 'Nosso café mais sofisticado: 84 pontos na escala SCA, avaliado pela Coopercitrus. Aroma de caramelo, chocolate e nozes, com sabor de chocolate ao leite, caramelo e nozes. Acidez média baixa, corpo médio alto e finalização média alta. 100% arábica, moído. 1kg.',
    descricao_en: 'Our most sophisticated coffee: 84 points on the SCA scale, rated by Coopercitrus. Aroma of caramel, chocolate and nuts, with a flavor of milk chocolate, caramel and nuts. Medium-low acidity, medium-high body and medium-high finish. 100% arabica, ground. 1kg.',
    descricao_es: 'Nuestro café más sofisticado: 84 puntos en la escala SCA, evaluado por Coopercitrus. Aroma a caramelo, chocolate y nueces, con sabor a chocolate con leche, caramelo y nueces. Acidez media baja, cuerpo medio alto y final medio alto. 100% arábica, molido. 1kg.',
    descricao_fr: 'Notre café le plus sophistiqué : 84 points sur l’échelle SCA, évalué par la Coopercitrus. Arômes de caramel, chocolat et noix, avec une saveur de chocolat au lait, caramel et noix. Acidité moyenne-faible, corps moyen-élevé et une finale moyenne-élevée. 100% arabica, moulu. 1kg.',
    descricao_zh: '我们最精致的咖啡：SCA评分体系84分，经Coopercitrus合作社评定。香气带有焦糖、巧克力与坚果的气息，口感呈现牛奶巧克力、焦糖与坚果风味。酸度中低，醇厚度中高，余韵绵长浓郁。100%阿拉比卡，研磨咖啡。1kg。',
    preco: 110.00,
    precoOriginal: 120.00,
    categorias: ['especial'],
    badge: '84 SCA',
    pesoGramas: 1050,
    pesoExibicaoGramas: 1000, // peso liquido anunciado (pesoGramas acima inclui embalagem, e e so pra frete)
    img: 'assets/produto-especial-500.jpg',
    imgs: ['assets/produto-especial-500.jpg', 'assets/laudo-cafe-especial.jpg']
  },
  {
    id: 'drip-coffee-caixa-10',
    nome: 'Drip Coffee',
    nome_en: 'Drip Coffee',
    nome_es: 'Drip Coffee',
    nome_fr: 'Drip Coffee',
    nome_zh: 'Drip Coffee',
    descricao: 'Café coado sem complicação: a praticidade do sachê individual, sem abrir mão do sabor. 100% arábica. Caixa com 10 unidades.',
    descricao_en: 'Hassle-free filter coffee: the convenience of an individual sachet, without giving up flavor. 100% arabica. Box of 10.',
    descricao_es: 'Café filtrado sin complicaciones: la practicidad del sobre individual, sin renunciar al sabor. 100% arábica. Caja con 10 unidades.',
    descricao_fr: 'Du café filtre sans complication : la praticité du sachet individuel, sans renoncer à la saveur. 100% arabica. Boîte de 10 unités.',
    descricao_zh: '无需繁琐步骤的挂耳咖啡：独立小包装带来便利，风味丝毫不打折扣。100%阿拉比卡。一盒10包。',
    preco: 65.99,
    precoOriginal: 90.00,
    categorias: ['sache'],
    pesoGramas: 400,
    img: 'assets/produto-drip-coffee.jpg',
    imgs: ['assets/produto-drip-coffee.jpg', 'assets/produto-drip-coffee-rotulo.jpg']
  },
  {
    id: 'caixa-drip-coffee-vazia',
    nome: 'Caixa do Drip Coffee (vazia)',
    nome_en: 'Drip Coffee Box (empty)',
    nome_es: 'Caja del Drip Coffee (vacía)',
    nome_fr: 'Boîte du Drip Coffee (vide)',
    nome_zh: 'Drip Coffee 收纳盒（空盒）',
    descricao: 'Só a caixa organizadora do nosso Drip Coffee, vendida vazia, sem os sachês de café dentro. Pra quem já tem e quer repor ou só precisa dela pra guardar as coisas.',
    descricao_en: 'Just the organizer box from our Drip Coffee, sold empty, without the coffee sachets inside. For anyone who already has one and wants a replacement, or just needs it for storage.',
    descricao_es: 'Solo la caja organizadora de nuestro Drip Coffee, vendida vacía, sin los sobres de café dentro. Para quien ya tiene una y quiere reponerla, o solo la necesita para guardar cosas.',
    descricao_fr: 'Juste la boîte organisatrice de notre Drip Coffee, vendue vide, sans les sachets de café à l\'intérieur. Pour qui en a déjà une et veut la remplacer, ou en a simplement besoin pour du rangement.',
    descricao_zh: '仅为我们Drip Coffee的收纳盒，空盒出售，不含咖啡包。适合已有产品想补充盒子，或只是需要用它来收纳物品的您。',
    preco: 20.00,
    categorias: ['acessorios'],
    pesoGramas: 50,
    img: 'assets/produto-drip-coffee.jpg',
    imgs: ['assets/produto-drip-coffee.jpg']
  },
  {
    id: 'drip-coffee-unidade',
    nome: 'Drip Coffee: Unidade',
    nome_en: 'Drip Coffee: Single Sachet',
    nome_es: 'Drip Coffee: Unidad',
    nome_fr: 'Drip Coffee: Sachet Individuel',
    nome_zh: 'Drip Coffee：单包装',
    descricao: 'Experimente antes de levar a caixa: 1 sachê individual de café coado, prático e saboroso. 100% arábica.',
    descricao_en: 'Try it before you commit to the box: 1 individual filter coffee sachet, convenient and full of flavor. 100% arabica.',
    descricao_es: 'Pruébalo antes de llevar la caja: 1 sobre individual de café filtrado, práctico y sabroso. 100% arábica.',
    descricao_fr: 'Essayez avant la boîte : 1 sachet individuel de café filtre, pratique et savoureux. 100% arabica.',
    descricao_zh: '在购买整盒前先试试看：1包独立装挂耳咖啡，方便又美味。100%阿拉比卡。',
    preco: 4.50,
    precoOriginal: 8.00,
    categorias: ['sache'],
    pesoGramas: 30,
    img: 'assets/produto-drip-coffee.jpg',
    imgs: ['assets/produto-drip-coffee.jpg'],
    // Mesma chave de tradução do selo da ficha (pdSeloMaisVendido em
    // drip-coffee.html) -- só esse produto tem o selo hoje, decisão já
    // tomada ali; o grid principal nunca mostrava esse selo, só a ficha.
    badge: 'mais_vendido'
  },
  // Combos — pesoGramas conferido na balança pelo dono (não é mais estimativa).
  {
    id: 'combo-experiencia-so-graos',
    nome: 'Combo Experiência Só Grãos',
    nome_en: 'Só Grãos Experience Combo',
    nome_es: 'Combo Experiencia Só Grãos',
    nome_fr: 'Combo Expérience Só Grãos',
    nome_zh: '只有豆子体验套装',
    descricao: 'O jeito ideal de conhecer as duas linhas da casa: 1 Café Especial 500g em grãos (84 pontos SCA) + 1 Café Tradicional 500g moído + caixa de madeira com 10 unidades de Drip Coffee.',
    descricao_en: 'The ideal way to get to know both of our coffee lines: 1 Specialty Coffee 500g whole beans (84 SCA points) + 1 Traditional Coffee 500g ground + wooden box with 10 Drip Coffee sachets.',
    descricao_es: 'La forma ideal de conocer las dos líneas de la casa: 1 Café Especial 500g en grano (84 puntos SCA) + 1 Café Tradicional 500g molido + caja de madera con 10 unidades de Drip Coffee.',
    descricao_fr: 'La façon idéale de découvrir nos deux lignes de café : 1 Café Spécial 500g en grains (84 points SCA) + 1 Café Traditionnel 500g moulu + boîte en bois avec 10 sachets de Drip Coffee.',
    descricao_zh: '认识我们两条产品线的理想方式：1袋特级咖啡500g咖啡豆（SCA 84分）+ 1袋传统咖啡500g研磨咖啡 + 装有10包Drip Coffee的木盒。',
    preco: 150.00,
    precoOriginal: 200.00,
    categorias: ['kits'],
    badge: 'Combo',
    pesoGramas: 1200,
    img: 'assets/produto-combo-experiencia.jpg',
    imgs: ['assets/produto-combo-experiencia.jpg']
  },
  {
    id: 'combo-classicos-so-graos',
    nome: 'Combo Clássicos Só Grãos',
    nome_en: 'Só Grãos Classics Combo',
    nome_es: 'Combo Clásicos Só Grãos',
    nome_fr: 'Combo Classiques Só Grãos',
    nome_zh: '只有豆子经典套装',
    descricao: 'Pra quem já é fã do nosso café do dia a dia: 2 Café Tradicional 500g moído + caixa de madeira com 10 unidades de Drip Coffee.',
    descricao_en: 'For those who already love our everyday coffee: 2 Traditional Coffee 500g ground + wooden box with 10 Drip Coffee sachets.',
    descricao_es: 'Para quien ya es fan de nuestro café del día a día: 2 Café Tradicional 500g molido + caja de madera con 10 unidades de Drip Coffee.',
    descricao_fr: 'Pour ceux qui aiment déjà notre café du quotidien : 2 Café Traditionnel 500g moulu + boîte en bois avec 10 sachets de Drip Coffee.',
    descricao_zh: '献给已经喜爱我们日常咖啡的您：2袋传统咖啡500g研磨咖啡 + 装有10包Drip Coffee的木盒。',
    preco: 124.99,
    precoOriginal: 150.00,
    categorias: ['kits'],
    badge: 'Combo',
    pesoGramas: 1200,
    img: 'assets/produto-combo-classicos.jpg',
    imgs: ['assets/produto-combo-classicos.jpg']
  },
  {
    id: 'combo-especiais-so-graos',
    nome: 'Combo Especiais Só Grãos',
    nome_en: 'Só Grãos Specialty Combo',
    nome_es: 'Combo Especiales Só Grãos',
    nome_fr: 'Combo Spéciaux Só Grãos',
    nome_zh: '只有豆子特级套装',
    descricao: 'Pra quem quer dobrar a experiência sensorial: 2 Café Especial 500g em grãos (84 pontos SCA) + caixa de madeira com 10 unidades de Drip Coffee.',
    descricao_en: 'For those who want to double the sensory experience: 2 Specialty Coffee 500g whole beans (84 SCA points) + wooden box with 10 Drip Coffee sachets.',
    descricao_es: 'Para quien quiere duplicar la experiencia sensorial: 2 Café Especial 500g en grano (84 puntos SCA) + caja de madera con 10 unidades de Drip Coffee.',
    descricao_fr: 'Pour ceux qui veulent doubler l\'expérience sensorielle : 2 Café Spécial 500g en grains (84 points SCA) + boîte en bois avec 10 sachets de Drip Coffee.',
    descricao_zh: '献给想要加倍感官体验的您：2袋特级咖啡500g咖啡豆（SCA 84分） + 装有10包Drip Coffee的木盒。',
    preco: 164.99,
    precoOriginal: 220.00,
    categorias: ['kits'],
    badge: 'Combo',
    pesoGramas: 1200,
    img: 'assets/produto-combo-especiais.jpg',
    imgs: ['assets/produto-combo-especiais.jpg']
  },
  {
    id: 'combo-trio-so-graos',
    nome: 'Combo Trio Só Grãos',
    nome_en: 'Só Grãos Trio Combo',
    nome_es: 'Combo Trío Só Grãos',
    nome_fr: 'Combo Trio Só Grãos',
    nome_zh: '只有豆子三重奏套装',
    descricao: 'O combo mais completo: 2 Café Tradicional 500g moído + 1 Café Especial 500g em grãos (84 pontos SCA).',
    descricao_en: 'The most complete combo: 2 Traditional Coffee 500g ground + 1 Specialty Coffee 500g whole beans (84 SCA points).',
    descricao_es: 'El combo más completo: 2 Café Tradicional 500g molido + 1 Café Especial 500g en grano (84 puntos SCA).',
    descricao_fr: 'Le combo le plus complet : 2 Café Traditionnel 500g moulu + 1 Café Spécial 500g en grains (84 points SCA).',
    descricao_zh: '最全面的套装：2袋传统咖啡500g研磨咖啡 + 1袋特级咖啡500g咖啡豆（SCA 84分）。',
    preco: 112.99,
    precoOriginal: 140.00,
    categorias: ['kits'],
    badge: 'Combo',
    pesoGramas: 1500,
    img: 'assets/produto-combo-trio.jpg',
    imgs: ['assets/produto-combo-trio.jpg']
  }
];

module.exports = { CATEGORIES, PRODUCTS };
