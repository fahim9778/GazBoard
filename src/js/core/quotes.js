/*
 * A short line under "Happy Inking !!" on an empty board: easy to remember, light, a little funny, and
 * worth a second look. A mix of film lines, sayings of well-known people, proverbs and folk tales from
 * around the world, and a few of GazBoard's own (those have no source line).
 *
 * Sources are given as people know them: a film line names the character and the film, a proverb its
 * country, a person their name. Only lines whose source is well documented are used - many famous
 * "quotes" belong to someone else, and those are left out. (Until 6.2 the lines were Stoic quotes,
 * ids 1 to 118; people found them heavy going, so they were retired.)
 *
 * Each board keeps ONE line for good, the way a notebook keeps its cover:
 *
 *   - A board made from now on stores the id of its line (doc.quote), picked from the whole list.
 *   - A board that stored one of the retired Stoic ids (1 to 118) gets a line of its own from that id,
 *     the same one every time: (id - 1) mod FIRST_BATCH, into the first batch.
 *   - A board from before quotes has no id. It gets one worked out from its own board id, over the
 *     first FIRST_BATCH lines only.
 *
 * So the rules for this list are:
 *   - an id is never reused, renumbered or removed, and 1 to 118 are never used again;
 *   - new lines only ever go on the END, with the next id;
 *   - FIRST_BATCH stays 75 for ever, so adding lines later never moves an existing board's line.
 *
 * The line is drawn over the board like the greeting, never on it: it is not an object, so it is never
 * saved into a picture, a PDF, a print or a share.
 */

export const FIRST_BATCH = 75;

/** The retired Stoic ids. */
export const RETIRED = 118;

export const QUOTES = [
  { id: 119, text: "Just keep swimming.", by: "Dory, Finding Nemo" },
  { id: 120, text: "To infinity and beyond!", by: "Buzz Lightyear, Toy Story" },
  { id: 121, text: "Do. Or do not. There is no try.", by: "Yoda, The Empire Strikes Back" },
  { id: 122, text: "Why do we fall? So we can learn to pick ourselves up.", by: "Batman Begins" },
  { id: 123, text: "Anyone can cook.", by: "Gusteau, Ratatouille" },
  { id: 124, text: "The past can hurt. But you can either run from it, or learn from it.", by: "Rafiki, The Lion King" },
  { id: 125, text: "Adventure is out there!", by: "Up" },
  { id: 126, text: "All we have to decide is what to do with the time that is given us.", by: "Gandalf, The Lord of the Rings" },
  { id: 127, text: "Even the smallest person can change the course of the future.", by: "Galadriel, The Fellowship of the Ring" },
  { id: 128, text: "Keep moving forward.", by: "Meet the Robinsons" },
  { id: 129, text: "Be curious, not judgmental.", by: "Ted Lasso" },
  { id: 130, text: "Happiness can be found even in the darkest of times, if one only remembers to turn on the light.", by: "Dumbledore, Harry Potter" },
  { id: 131, text: "Life is like a box of chocolates. You never know what you're gonna get.", by: "Forrest Gump" },
  { id: 132, text: "I'm not superstitious, but I am a little stitious.", by: "Michael Scott, The Office" },
  { id: 133, text: "Hakuna matata. It means no worries.", by: "The Lion King" },
  { id: 134, text: "Imagination is more important than knowledge.", by: "Albert Einstein" },
  { id: 135, text: "Life is like riding a bicycle. To keep your balance you must keep moving.", by: "Albert Einstein" },
  { id: 136, text: "Stay hungry. Stay foolish.", by: "Steve Jobs" },
  { id: 137, text: "You can't use up creativity. The more you use, the more you have.", by: "Maya Angelou" },
  { id: 138, text: "Do the best you can until you know better. Then when you know better, do better.", by: "Maya Angelou" },
  { id: 139, text: "The most damaging phrase in the language is: 'We've always done it this way.'", by: "Grace Hopper" },
  { id: 140, text: "The more that you read, the more things you will know. The more that you learn, the more places you'll go.", by: "Dr. Seuss" },
  { id: 141, text: "Today you are You, that is truer than true. There is no one alive who is Youer than You.", by: "Dr. Seuss" },
  { id: 142, text: "Not all those who wander are lost.", by: "J. R. R. Tolkien" },
  { id: 143, text: "Hope is the thing with feathers.", by: "Emily Dickinson" },
  { id: 144, text: "If no one answers your call, walk on alone.", by: "Rabindranath Tagore" },
  { id: 145, text: "It is our choices that show what we truly are, far more than our abilities.", by: "Dumbledore, Harry Potter" },
  { id: 146, text: "Fall seven times, stand up eight.", by: "Japanese proverb" },
  { id: 147, text: "Even monkeys fall from trees.", by: "Japanese proverb" },
  { id: 148, text: "Little by little, the bird builds its nest.", by: "French proverb" },
  { id: 149, text: "A journey of a thousand miles begins with a single step.", by: "Laozi, Tao Te Ching" },
  { id: 150, text: "Teachers open the door, but you must enter by yourself.", by: "Chinese proverb" },
  { id: 151, text: "Even if the sky falls, there is a hole to climb out of.", by: "Korean proverb" },
  { id: 152, text: "No matter how far you've gone down the wrong road, turn back.", by: "Turkish proverb" },
  { id: 153, text: "Shared joy is double joy; shared sorrow is half a sorrow.", by: "Swedish proverb" },
  { id: 154, text: "Patience bears sweet fruit.", by: "Bangla proverb" },
  { id: 155, text: "When ten work together, win or lose, there is no shame.", by: "Bangla proverb" },
  { id: 156, text: "Can't dance? Then the courtyard must be crooked.", by: "Bangla proverb" },
  { id: 157, text: "The thief runs off, and then the wisdom arrives.", by: "Bangla proverb" },
  { id: 158, text: "Loud thunder, little rain.", by: "Bangla proverb" },
  { id: 159, text: "Slow and steady wins the race.", by: "Aesop, The Tortoise and the Hare" },
  { id: 160, text: "Little friends may prove great friends.", by: "Aesop, The Lion and the Mouse" },
  { id: 161, text: "Many hands make light work.", by: "English proverb" },
  { id: 162, text: "Rome wasn't built in a day.", by: "Proverb" },
  { id: 163, text: "Fortune favours the bold.", by: "Latin proverb" },
  { id: 164, text: "The best time to plant a tree was twenty years ago. The second best time is now.", by: "Proverb" },
  { id: 165, text: "Smooth seas do not make skilful sailors.", by: "Proverb" },
  { id: 166, text: "If you want to go fast, go alone. If you want to go far, go together.", by: "Proverb" },
  { id: 167, text: "Necessity is the mother of invention.", by: "Proverb" },
  { id: 168, text: "Every day is a school day.", by: "Saying" },
  { id: 169, text: "Every masterpiece started as a mess someone refused to erase." },
  { id: 170, text: "Done is a nice place. Perfect is a town nobody has found." },
  { id: 171, text: "Small steps still count. Ask any staircase." },
  { id: 172, text: "Think on paper. Your head has terrible storage." },
  { id: 173, text: "The blank page isn't judging you. It's just shy." },
  { id: 174, text: "Mistakes are just ideas that showed up early." },
  { id: 175, text: "Start before you're ready. Ready is always running late." },
  { id: 176, text: "Explain it simply. If you can't, draw an arrow." },
  { id: 177, text: "Undo is for boards. For life, there's 'try again'." },
  { id: 178, text: "Doodling counts as thinking. We checked." },
  { id: 179, text: "Big plans fit on small sticky notes." },
  { id: 180, text: "When in doubt, draw a box and label it." },
  { id: 181, text: "Every expert was once a beginner who didn't quit on a Tuesday." },
  { id: 182, text: "Write it down. Future you is forgetful, and grateful." },
  { id: 183, text: "Good things take time. Great things take snacks." },
  { id: 184, text: "Motivation is a guest. Habit lives here." },
  { id: 185, text: "Kindness is the one thing that never needs undo." },
  { id: 186, text: "Erase without guilt. Every crumb was a lesson." },
  { id: 187, text: "Your brain is for having ideas, not for holding them. That's what boards are for." },
  { id: 188, text: "Make something today that didn't exist yesterday." },
  { id: 189, text: "Be brave enough to be bad at something new." },
  { id: 190, text: "Ask the 'silly' question. Half the room is waiting for you to." },
  { id: 191, text: "Clear the board. Keep the lesson." },
  { id: 192, text: "Nobody gets it on the first try. That's why there's a second." },
  { id: 193, text: "Rest is part of the work. Even pens need their caps." }
];

const BY_ID = new Map(QUOTES.map((q) => [q.id, q]));

/** A board's stored quote id is only kept when it looks like one. */
export function quoteId(v) {
  return Number.isInteger(v) && v > 0 && v < 1e6 ? v : undefined;
}

/** A line for a brand new board, from the whole list. */
export function pickQuote(random = Math.random) {
  return QUOTES[Math.floor(random() * QUOTES.length) % QUOTES.length].id;
}

/** FNV-1a: small, fast, and the same answer on every device for ever. */
function hash(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

/**
 * The line this board shows.
 *
 * Its own stored id when this build knows it; a retired Stoic id becomes a line of the first batch;
 * otherwise - a board from before quotes, or one made by a newer version with lines this one has not
 * got yet - one chosen from its board id over the first batch.
 */
export function quoteFor(doc) {
  if (!doc) return null;
  const id = quoteId(doc.quote);
  const own = BY_ID.get(id);
  if (own) return own;
  if (id && id <= RETIRED) return QUOTES[(id - 1) % FIRST_BATCH];
  return QUOTES[hash(String(doc.id || '')) % FIRST_BATCH];
}
