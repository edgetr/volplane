import { runFile } from './own-session'

// Electron on macOS flags misspellings but returns no dictionarySuggestions (electron/electron#24455).
// Ask the native NSSpellChecker directly, in the language detected from the surrounding text.
const SCRIPT = `ObjC.import('AppKit'); ObjC.import('NaturalLanguage');
function run(argv) {
  const [word, context] = argv
  const recognizer = $.NLLanguageRecognizer.alloc.init
  recognizer.processString($(context))
  const detected = ObjC.unwrap(recognizer.dominantLanguage) || ''
  const checker = $.NSSpellChecker.sharedSpellChecker
  const language = ObjC.deepUnwrap(checker.availableLanguages).includes(detected) ? $(detected) : $()
  const guesses = checker.guessesForWordRangeInStringLanguageInSpellDocumentWithTag($.NSMakeRange(0, word.length), $(word), language, 0)
  const out = []
  for (let i = 0; i < guesses.count && i < 6; i++) out.push(ObjC.unwrap(guesses.objectAtIndex(i)))
  return JSON.stringify(out)
}`

export function spellingGuesses(word: string, context: string): Promise<string[]> {
  // Only plain words reach osascript, and `--` ends option parsing so neither value can become script.
  if (process.platform !== 'darwin' || !/^\p{L}[\p{L}\p{M}'’-]{0,63}$/u.test(word))
    return Promise.resolve([])
  return new Promise((resolve) => {
    runFile(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', SCRIPT, '--', word, context.slice(0, 500) || word],
      { timeout: 1500 },
      (error, stdout) => {
        if (error) return resolve([])
        try {
          const value: unknown = JSON.parse(stdout)
          resolve(
            Array.isArray(value)
              ? value.filter((item): item is string => typeof item === 'string' && item.length <= 64)
              : []
          )
        } catch {
          resolve([])
        }
      }
    )
  })
}
