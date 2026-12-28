const chineseDigits = '零一二三四五六七八九';
const englishDigits = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];

function imageCount(token: string) {
  if (/^\d+$/.test(token)) return Number(token);
  const number = token.replace('两', '二');
  if (number.includes('十')) {
    const [tens, units] = number.split('十');
    return (tens ? chineseDigits.indexOf(tens) : 1) * 10 + (units ? chineseDigits.indexOf(units) : 0);
  }
  return chineseDigits.includes(number) ? chineseDigits.indexOf(number) : englishDigits.indexOf(number.toLowerCase());
}

const imageNoun = '图片|效果图|配图|图像|图|照片|海报|插画|画面|图标|封面';
const chineseCount = '(\\d+|[一二两三四五六七八九]?十[一二三四五六七八九]?|[一二两三四五六七八九])\\s*(?:张|幅|组)\\s*';
const chineseOrder = new RegExp(`^(?:(?:请帮我|帮我|请|给我|我想要|我需要)\\s*)?(?:生成|绘制|制作|画|做|出|产出)?\\s*${chineseCount}(?!(?:桌子|椅子|床|纸张|纸牌|嘴|网|弓))(?=[^，。；;\\n]{0,28}(?:${imageNoun})(?=$|[，。；;、,：:！!\\s]|的))`, 'i');
const englishOrder = /^(?:please\s+)?(?:(?:generate|make|create|draw|render|produce)\s+)?(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?=(?:(?:different|separate|distinct)\s+)?(?:images?|pictures?|photos?|posters?|illustrations?|icons?)\b)/i;
const gridTerm = '四宫格|九宫格|多宫格|宫格|拼贴|拼图|分镜表|contact\\s+sheet|collage|split\\s+panels?';
const negatedGrid = new RegExp(`(?:不要|别|避免|勿|禁止|不使用|不做|不画|不生成|不含|无|\\bno\\b|\\bwithout\\b|\\bavoid\\b|\\bdon['’]t\\b)\\s*(?:(?:输出|出现|做成|生成|使用|画|做|any|make|generate)\\s*)?(?:${gridTerm})(?:\\s*(?:、|或|和|及|/|\\bor\\b|\\band\\b)\\s*(?:${gridTerm}))*`, 'gi');
const grid = new RegExp(gridTerm, 'i');
const separators = /^[\s，。；;、,：:！!]+|[\s，。；;、,：:！!]+$/g;

/** 张数由任务参数决定。保留主体描述，以及用户明确指定的拼贴布局。 */
export function imagePrompt(raw: string) {
  const original = raw.trim();
  const collage = grid.test(original.replace(negatedGrid, ''));
  const order = chineseOrder.exec(original) || englishOrder.exec(original);
  if (!order || imageCount(order[1]) <= 1) return { prompt: original, collage, requestedCount: undefined };

  let subject = original.slice(order[0].length).replace(separators, '');
  subject = subject.replace(new RegExp(`^(?:不同的|不一样的|独立的)?(?:${imageNoun})(?:的|\\s+)?(?=$|[，。；;、,：:！!]|$)`, 'i'), '').replace(separators, '');
  subject = subject.replace(/^(?:(?:different|separate|distinct)\s+)?(?:images?|pictures?|photos?|posters?|illustrations?|icons?)(?:\s+of\b)?\b/i, '').replace(separators, '');
  const hasSubject = subject.replace(negatedGrid, '').replace(separators, '').length > 0;
  return { prompt: hasSubject ? subject : '生成一幅完整的独立画面', collage, requestedCount: imageCount(order[1]) };
}

export const SINGLE_IMAGE_DIRECTION = '每张输出都是一幅完整独立的画面，避免四宫格、多格排版或拼贴';
