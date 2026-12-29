var assert  = require("assert");
var respMod = require("..");

// Run the middleware against a mock req/res, feeding the given Buffer
// chunks to res.write() and an optional final chunk to res.end().
// Returns the exact bytes passed to the underlying res.
function run(chunks, endChunk) {
    var middleware = respMod({
        rules: [
            {
                match: /<\/body>/i,
                fn: function () {
                    return "<!--injected--></body>";
                }
            }
        ]
    });
    var req = {
        url: "/",
        headers: { host: "localhost", accept: "text/html" }
    };
    var out = [];
    var res = {
        writeHead: function () {},
        getHeader: function () { return undefined; },
        removeHeader: function () {},
        setHeader: function () {},
        write: function (chunk) {
            out.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
            return true;
        },
        end: function (chunk) {
            if (chunk !== undefined) {
                out.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
            }
        }
    };
    middleware(req, res, function () {
        chunks.forEach(function (chunk) {
            res.write(chunk);
        });
        res.end(endChunk);
    });
    return Buffer.concat(out);
}

describe("multi-byte UTF-8 split across chunks", function () {
    // The Cyrillic letter below is 2 bytes (0xD0 0xB2); splitting the
    // body inside it mimics a character straddling the 64KB
    // fs.createReadStream chunk boundary.
    var body = Buffer.from("<html><body>" + new Array(101).join("a") + "в" +
        new Array(11).join("b") + "</body></html>", "utf8");
    var splitAt = body.indexOf(0xd0) + 1;

    it("is not corrupted when split across two write() chunks", function () {
        var text = run([body.slice(0, splitAt), body.slice(splitAt)]).toString("utf8");
        assert.notEqual(text.indexOf("в"), -1);
        assert.equal(text.indexOf("�"), -1);
        assert.notEqual(text.indexOf("<!--injected-->"), -1);
    });

    it("is not corrupted when split across write() and end()", function () {
        var text = run([body.slice(0, splitAt)], body.slice(splitAt)).toString("utf8");
        assert.notEqual(text.indexOf("в"), -1);
        assert.equal(text.indexOf("�"), -1);
        assert.notEqual(text.indexOf("<!--injected-->"), -1);
    });

    it("is not corrupted for a 4-byte character split across writes", function () {
        var emojiBody = Buffer.from("<html><body>x😀y</body></html>", "utf8");
        var emojiSplit = emojiBody.indexOf(0xf0) + 2;
        var text = run([emojiBody.slice(0, emojiSplit), emojiBody.slice(emojiSplit)]).toString("utf8");
        assert.notEqual(text.indexOf("😀"), -1);
        assert.equal(text.indexOf("�"), -1);
    });

    it("still passes non-HTML bytes through untouched", function () {
        var binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xd0, 0xb2, 0x00, 0xff]);
        var out = run([binary.slice(0, 5), binary.slice(5)]);
        assert.equal(out.toString("hex"), binary.toString("hex"));
    });

    it("passes non-HTML through even after a partial-character first chunk", function () {
        var first = Buffer.from([0xd0]);
        var rest = Buffer.from("not html at all", "utf8");
        var out = run([first, rest]);
        assert.equal(out.toString("hex"), Buffer.concat([first, rest]).toString("hex"));
    });
});
