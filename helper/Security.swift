// Recognises security mails (one-time codes, password resets, sign-in links).
// The same matcher as src/security.ts, on the same word list (shared/security-words.json, put into the binary by the
// build). Keep the two alike; test/helper.test.ts compares them.
// Origin: redpop/apple-mail-mcp 0.4.0, src/securityMail.ts (MIT, (c) 2026 Martin Alker).

import Foundation

let withheldSubject = "[withheld: security mail]"

struct SecurityWords: Decodable {
    let keywords: [String]
    let subjectCodeWords: [String]
}

struct SecurityMatcher {
    private let keywordRe: NSRegularExpression
    private let codeWordRe: NSRegularExpression
    private let digitsRe = try! NSRegularExpression(pattern: "(?<![\\p{L}\\p{N}])[0-9]+(?:[ -][0-9]+)*(?![\\p{L}\\p{N}])")
    private let groupRe = try! NSRegularExpression(pattern: "[0-9]+")

    init(words: SecurityWords) {
        keywordRe = SecurityMatcher.wordsRe(words.keywords)
        codeWordRe = SecurityMatcher.wordsRe(words.subjectCodeWords)
    }

    /// Lower case, NFC, ß as ss.
    static func fold(_ s: String) -> String {
        s.lowercased().precomposedStringWithCanonicalMapping.replacingOccurrences(of: "ß", with: "ss")
    }

    /// Hyphens count as spaces.
    static func unhyphen(_ s: String) -> String {
        String(String.UnicodeScalarView(s.unicodeScalars.map { u in
            (u == "-" || (0x2010...0x2015).contains(u.value)) ? " " : u
        }))
    }

    /// One keyword as a pattern: any amount of white space, '*' = up to two words in between.
    private static func keywordSource(_ keyword: String) -> String {
        var out = ""
        for token in unhyphen(fold(keyword)).split(whereSeparator: { $0.isWhitespace }) {
            if token == "*" {
                out += "(?:\\s+[\\p{L}\\p{N}]+){0,2}"
            } else {
                out += (out.isEmpty ? "" : "\\s+") + NSRegularExpression.escapedPattern(for: String(token))
            }
        }
        return out
    }

    private static func wordsRe(_ words: [String]) -> NSRegularExpression {
        let sources = Set(words).map(keywordSource).sorted { $0.count > $1.count }
        return try! NSRegularExpression(pattern: "(?<![\\p{L}\\p{N}])(?:\(sources.joined(separator: "|")))(?![\\p{L}\\p{N}])")
    }

    private func matches(_ re: NSRegularExpression, _ s: String) -> Bool {
        re.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) != nil
    }

    /// 4 to 8 digits in total; when grouped (482 913), every group has 2 to 4 digits.
    private func isCode(_ groups: ArraySlice<Int>) -> Bool {
        let total = groups.reduce(0, +)
        if total < 4 || total > 8 { return false }
        return groups.count == 1 || groups.allSatisfy { $0 >= 2 && $0 <= 4 }
    }

    private func hasCode(_ s: String) -> Bool {
        let ns = s as NSString
        for run in digitsRe.matches(in: s, range: NSRange(location: 0, length: ns.length)) {
            let lengths = groupRe.matches(in: s, range: run.range).map { $0.range.length }
            for i in lengths.indices {
                for j in i..<lengths.count where isCode(lengths[i...j]) { return true }
            }
        }
        return false
    }

    /// True when the subject, or the text if given, looks like a security mail.
    func isSecurityMail(subject: String, text: String? = nil) -> Bool {
        let s = SecurityMatcher.fold(subject)
        let subjectWords = SecurityMatcher.unhyphen(s)
        if matches(keywordRe, subjectWords) { return true }
        if hasCode(s) && matches(codeWordRe, subjectWords) { return true }
        guard let text else { return false }
        return matches(keywordRe, SecurityMatcher.unhyphen(SecurityMatcher.fold(text)))
    }
}
