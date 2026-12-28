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
const chineseRequest = '(?:(?:请帮我|帮我|请|给我|我想要|我需要)\\s*)?';
const chineseVerb = '(?:生成|绘制|制作|画|做|出|产出)';
const chineseOrder = new RegExp(`^${chineseRequest}${chineseVerb}?\\s*${chineseCount}(?!(?:桌子|椅子|床|纸张|纸牌|嘴|网|弓))(?=$|.{0,28}(?:${imageNoun})(?=$|[、：:\\s]|的))`, 'i');
const englishOrder = /^(?:please\s+)?(?:(?:generate|make|create|draw|render|produce)\s+)?(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?=(?:(?:different|separate|distinct)\s+)?(?:images?|pictures?|photos?|posters?|illustrations?|icons?)\b)/i;
const explicitOrder = new RegExp(`^${chineseRequest}${chineseVerb}|^(?:please\\s+)?(?:generate|make|create|draw|render|produce)\\s+`, 'i');
const gridTerm = '四宫格|九宫格|多宫格|宫格|拼贴|拼图|分镜表|contact\\s+sheet|collage|split\\s+panels?';
const negatedGrid = new RegExp(`(?:不要|别|避免|勿|禁止|不使用|不做|不画|不生成|不含|无|\\bno\\b|\\bwithout\\b|\\bavoid\\b|\\bdon['’]t\\b)\\s*(?:(?:输出|出现|做成|生成|使用|画|做|any|make|generate)\\s*)?(?:${gridTerm})(?:\\s*(?:、|或|和|及|/|\\bor\\b|\\band\\b)\\s*(?:${gridTerm}))*`, 'gi');
const grid = new RegExp(gridTerm, 'i');
const separators = /^[\s，。；;、,：:！!]+|[\s，。；;、,：:！!]+$/g;
const clauseBreak = /([，。；！？,;!?\n]+|(?<!\d)\.|\.(?!\d))/;
const bareImageNoun = new RegExp(`^(?:不同的|不一样的|独立的)?(?:${imageNoun})(?:的|\\s+)?(?=$|[、：:])`, 'i');

function removeOrderPrefix(subject: string) {
  return subject.replace(separators, '')
    .replace(bareImageNoun, '').replace(separators, '')
    .replace(/^(?:(?:different|separate|distinct)\s+)?(?:images?|pictures?|photos?|posters?|illustrations?|icons?)(?:\s+of\b)?\b/i, '')
    .replace(separators, '');
}

/** 张数由任务参数决定。保留主体描述，以及用户明确指定的拼贴布局。 */
export function imagePrompt(raw: string) {
  const original = raw.trim();
  const collage = grid.test(original.replace(negatedGrid, ''));
  const parts = original.split(clauseBreak);
  let requestedCount: number | undefined;
  let subject = '';
  for (let i = 0; i < parts.length; i += 2) {
    const clause = parts[i].trimStart();
    const order = i === 0 || explicitOrder.test(clause) ? chineseOrder.exec(clause) || englishOrder.exec(clause) : null;
    const count = order ? imageCount(order[1]) : 0;
    let remaining = parts[i];
    if (order && count > 1) {
      requestedCount ??= count;
      const content = removeOrderPrefix(clause.slice(order[0].length));
      remaining = content ? parts[i].slice(0, parts[i].length - clause.length) + content : '';
    }
    if (remaining.trim()) subject += (subject ? parts[i - 1] || '' : '') + remaining;
  }
  if (requestedCount === undefined) return { prompt: original, collage, requestedCount };

  const prompt = subject.replace(separators, '');
  const hasSubject = prompt.replace(negatedGrid, '').replace(separators, '').length > 0;
  return { prompt: hasSubject ? prompt : '生成一幅完整的独立画面', collage, requestedCount };
}

export const SINGLE_IMAGE_DIRECTION = '每张输出都是一幅完整独立的画面，避免四宫格、多格排版或拼贴';
