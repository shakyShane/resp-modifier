"use strict";

var utils         = require("./lib/utils");
var debug         = require("debug")("resp-mod");
var StringDecoder = require("string_decoder").StringDecoder;

function RespModifier (opts) {

    // options
    opts               = opts || {};
    opts.blacklist     = utils.toArray(opts.blacklist)     || [];
    opts.whitelist     = utils.toArray(opts.whitelist)     || [];
    opts.hostBlacklist = utils.toArray(opts.hostBlacklist) || [];
    opts.rules         = opts.rules                        || [];
    opts.ignore        = opts.ignore || opts.excludeList   || utils.defaultIgnoreTypes;

    // helper functions
    opts.regex = (function () {
        var matches = opts.rules.map(function (item) {
            return item.match.source;
        }).join("|");
        return new RegExp(matches);
    })();

    var respMod        = this;

    respMod.opts       = opts;
    respMod.middleware = respModifierMiddleware;
    respMod.update = function (key, value) {
        if (respMod.opts[key]) {
            respMod.opts[key] = value;
        }
        return respMod;
    };

    function respModifierMiddleware(req, res, next) {

        if (res._respModifier) {
            debug("Reject req", req.url);
            return next();
        }
        debug("Accept req", req.url);

        res._respModifier = true;

        var writeHead   = res.writeHead;
        var runPatches  = true;
        var write       = res.write;
        var end         = res.end;
        var singlerules = utils.isWhiteListedForSingle(req.url, respMod.opts.rules);

        var withoutSingle = respMod.opts.rules.filter(function (rule) {
            if (rule.paths && rule.paths.length) {
                return false;
            }
            return true;
        });

        /**
         * Exit early for blacklisted domains
         */
        if (respMod.opts.hostBlacklist.indexOf(req.headers.host) > -1) {
            return next();
        }

        if (singlerules.length) {
            modifyResponse(singlerules, true);
        } else {
            if (utils.isWhitelisted(req.url, respMod.opts.whitelist)) {
                modifyResponse(withoutSingle, true);
            } else {
                if (!utils.hasAcceptHeaders(req) || utils.inBlackList(req.url, respMod.opts)) {
                    debug("Black listed or no text/html headers", req.url);
                    return next();
                } else {
                    modifyResponse(withoutSingle);
                }
            }
        }

        next();

        /**
         * Actually do the overwrite
         * @param {Array} rules
         * @param {Boolean} [force] - if true, will always attempt to perform
         * an overwrite - regardless of whether it appears to be HTML or not
         */
        function modifyResponse(rules, force) {

            req.headers["accept-encoding"] = "identity";

            // Decode Buffer chunks with a StringDecoder so a multi-byte
            // character split across chunk boundaries (e.g. at the 64KB
            // fs.createReadStream boundary) is buffered until complete
            // instead of each half becoming U+FFFD via chunk.toString().
            var decoder = null;
            // Raw chunks held only until the HTML check passes, so they
            // can be replayed untouched if the response is not HTML.
            var pendingRaw = force ? null : [];

            function decode(chunk, encoding) {
                if (!decoder) {
                    decoder = new StringDecoder(typeof encoding === "string" ? encoding : "utf8");
                }
                return decoder.write(chunk);
            }

            function flushDecoder(chunk, encoding) {
                if (!decoder) {
                    return chunk ? chunk.toString(typeof encoding === "string" ? encoding : "utf8") : "";
                }
                var text = decoder.end(chunk);
                decoder = null;
                return text;
            }

            function restore() {
                res.writeHead = writeHead;
                res.write = write;
                res.end = end;
            }

            res.push = function (chunk) {
                res.data = (res.data || "") + chunk;
            };

            res.write = function (string, encoding) {

                if (!runPatches) {
                    return write.call(res, string, encoding);
                }

                if (string !== undefined) {
                    var body;
                    if (string instanceof Buffer) {
                        if (pendingRaw) {
                            pendingRaw.push(string);
                        }
                        body = decode(string, encoding);
                    } else {
                        // Flush any buffered partial character before the
                        // already-decoded string chunk to preserve order.
                        body = flushDecoder() + string;
                    }
                    // If this chunk appears to be valid, push onto the res.data stack.
                    // An empty body means the chunk was only part of a
                    // multi-byte character; wait for the next chunk
                    // before deciding whether this is HTML.
                    if (force || body === "" || utils.isHtml(body) || utils.isHtml(res.data)) {
                        if (utils.isHtml(body) || utils.isHtml(res.data)) {
                            pendingRaw = null;
                        }
                        res.push(body);
                    } else {
                        restore();
                        if (pendingRaw && pendingRaw.length) {
                            var raw = pendingRaw;
                            pendingRaw = null;
                            raw.forEach(function (chunk) {
                                write.call(res, chunk);
                            });
                            if (!(string instanceof Buffer)) {
                                write.call(res, string, encoding);
                            }
                            return true;
                        }
                        return write.call(res, string, encoding);
                    }
                }
                return true;
            };

            res.writeHead = function () {
                if (!runPatches) {
                    return writeHead.apply(res, arguments);
                }

                var headers = arguments[arguments.length - 1];

                if (typeof headers === "object") {
                    for (var name in headers) {
                        if (/content-length/i.test(name)) {
                            delete headers[name];
                        }
                    }
                }

                if (res.getHeader("content-length")) {
                    res.removeHeader("content-length");
                }

                writeHead.apply(res, arguments);
            };

            res.end = function (string, encoding) {

                res.data = res.data || "";

                if (string instanceof Buffer) {
                    // Complete any character split between the last
                    // write() chunk and this final chunk.
                    res.data += flushDecoder(string, encoding);
                } else {
                    res.data += flushDecoder();
                    if (typeof string === "string") {
                        res.data += string;
                    }
                }

                if (!runPatches) {
                    return end.call(res, string, encoding);
                }

                if (!force && pendingRaw && !utils.isHtml(res.data)) {
                    // Never confirmed as HTML (e.g. only partial
                    // multi-byte chunks were seen): replay the raw
                    // bytes untouched instead of the decoded text.
                    restore();
                    pendingRaw.forEach(function (chunk) {
                        write.call(res, chunk);
                    });
                    pendingRaw = null;
                    if (string !== undefined) {
                        write.call(res, string, typeof encoding === "string" ? encoding : undefined);
                    }
                    return end.call(res);
                }

                // Check if our body is HTML, and if it does not already have the snippet.
                if (force || utils.isHtml(res.data) && !utils.snip(res.data)) {
                    // Include, if necessary, replacing the entire res.data with the included snippet.
                    res.data = utils.applyRules(rules, res.data, req, res);
                    runPatches = false;
                }
                if (res.data !== undefined && !res._header) {
                    res.setHeader("content-length", Buffer.byteLength(res.data, typeof encoding === "string" ? encoding : "utf8"));
                }
                end.call(res, res.data, typeof encoding === "string" ? encoding : undefined);
            };
        }
    }

    return respMod;
}

module.exports = function (opts) {
    var resp = new RespModifier(opts);
    return resp.middleware;
};

module.exports.create = function (opts) {
    var resp = new RespModifier(opts);
    return resp;
};

module.exports.utils = utils;
