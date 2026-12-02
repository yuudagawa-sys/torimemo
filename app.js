/* フォルポ（Folpo）— ホーム画面アプリ版
 *
 * 写真・録音・録画・メモはすべて端末の中（IndexedDB）に入ります。
 * サーバーには何も送りません。通信が無くても動きます。
 */
(function () {
  "use strict";

  /* いまの版。sw.js の CACHE と同じ数にすること。
     切り替わったかどうかを、画面の側でも分かるようにしてある。
     黙って新しくなっていると、直したはずのものが
     届いているのか分からない */
  var APPVER = "133";

  /* ============================================================
     小道具
     ============================================================ */
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  };
  var pad2 = function (n) { return (n < 10 ? "0" : "") + n; };
  var clock = function (ms) {
    var s = Math.round((ms || 0) / 1000);
    return pad2(Math.floor(s / 60)) + ":" + pad2(s % 60);
  };
  var today = function () {
    var d = new Date();
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
  };
  /* 番号。先頭は時刻（並べたとき作った順になる）、うしろは乱数。
     Math.random の6桁では、同じミリ秒にたくさん作ると重なる恐れがあったので、
     使えるときは暗号用の乱数で10桁にする */
  var uid = function () {
    var tail = "";
    try {
      var a = new Uint8Array(8);
      crypto.getRandomValues(a);
      tail = Array.prototype.map.call(a, function (x) { return (x % 36).toString(36); }).join("").slice(0, 10);
    } catch (e) {}
    if (tail.length < 10) tail = (tail + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2)).slice(0, 10);
    return Date.now().toString(36) + tail;
  };
  var mb = function (b) {
    if (b == null) return "";
    if (b >= 1073741824) return (b / 1073741824).toFixed(1) + "GB";
    if (b >= 1048576) return (b / 1048576).toFixed(1) + "MB";
    if (b >= 1024) return Math.round(b / 1024) + "KB";
    return b + "B";
  };
  var safeName = function (s) {
    return String(s || "").replace(/[\/\\:*?"<>|\u0000-\u001f]/g, "_").replace(/[\s-]+/g, "_").trim() || "無題";
  };

  var toastTimer = null;
  function toast(msg, bad) {
    var t = $("toast");
    t.textContent = msg;
    t.className = "toast on" + (bad ? " bad" : "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.className = "toast"; }, bad ? 5200 : 2600);
  }
  function progress(pct) {
    var b = $("bar");
    if (pct == null) { b.className = "bar"; b.style.width = "0"; return; }
    b.className = "bar on";
    b.style.width = Math.max(3, Math.min(100, pct)) + "%";
    if (pct >= 100) setTimeout(function () { b.className = "bar"; b.style.width = "0"; }, 380);
  }
  function why(e) {
    if (!e) return "原因不明のエラーです（詳細なし）。ページを再読み込みしてお試しください。";
    if (e.name === "QuotaExceededError" || (e.message || "").indexOf("quota") >= 0) {
      return "端末の空き容量が足りません。いらないフォルダを削除するか、写真アプリ側を整理してください。";
    }
    if (e.name === "SecurityError" || e.name === "InvalidStateError") {
      return "この画面では保存が許可されていません（" + e.name + "）。アプリとして開き直すと解決します。";
    }
    var m = e.message || String(e);
    /* 黙って合鍵を取り直せなかったときの合図。中の言葉なので、
       そのまま出すと「quiet」とだけ表示されてしまう */
    if (m === "quiet") {
      return "Googleとつながりませんでした。この画面をひと触りすると、つなぎ直します。"
        + "それでも続くときは、" + meWhere() + "から、もう一度ログインしてください。";
    }
    if (e.name && e.name !== "Error" && m.indexOf(e.name) < 0) m += "（" + e.name + "）";
    return m;
  }

  /* ============================================================
     保存庫（IndexedDB）
     ============================================================ */
  /* ============================================================
     同期のための下ごしらえ
     二つの端末で同じものを触ったとき、どちらが新しいかを
     決められないと合わせようがない。そこで記録のひとつひとつに
     「いつ・どの端末で変えたか」を必ず持たせる。
     ============================================================ */
  /* 端末の見分け札。画面に出る呼び名と違い、こちらは変えない */
  function devId() {
    var v = recall("devid");
    if (!v) {
      v = "d" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      remember("devid", v);
    }
    return v;
  }

  /* 時刻を持たせる置き場。blobs は中身が変わらないので要らない。
     変わったかどうかは、それを指しているアイテムのほうで分かる */
  var TRACKED = ["exhibitions", "items", "templates", "brands", "boards"];
  function tracked(store) { return TRACKED.indexOf(store) >= 0; }

  /* ------------------------------------------------------------
     版の札（v130）
     どちらが新しいかを、時刻ではなく「どの版から直したか」で決める。
     端末の時計がずれていても、答えが変わらないようにするため。
       ver  … この版の札。「端末の札:通し番号」
       hist … これまでの版の札（この版が、どの版を土台に直されたか）
     相手の版の札が、こちらの hist にあれば、こちらのほうが新しい。
     どちらの hist にも相手が無ければ、両方で別々に直した（ぶつかった）。
     同期の合間に何度直しても、送るまでは同じ版のまま上書きする。
     そうしないと、メモを1文字打つたびに hist が伸びてしまう
     ------------------------------------------------------------ */
  var HIST_MAX = 60;
  /* 札の無い前からの記録は、時刻と端末から札を作る。
     同期済みのものなら、どの端末でも同じ札になる */
  function verOf(r) { return (r && r.ver) || ("old:" + ((r && r.upBy) || "") + ":" + Number((r && r.upAt) || 0)); }
  function histOf(r) { return (r && r.hist) || []; }
  function nextVer() {
    var n = Number(recall("vcount") || 0) + 1;
    remember("vcount", String(n));
    return devId() + ":" + n;
  }
  function verNo(v) {
    var m = /^(.*):(\d+)$/.exec(String(v || ""));
    return m ? { dev: m[1], n: Number(m[2]) } : null;
  }
  /* この端末で作って、まだ送っていない版か */
  function unsentVer(v) {
    var p = verNo(v);
    return !!p && p.dev === devId() && p.n > Number(recall("vsealed") || 0);
  }
  function bumpVer(obj) {
    var cur = obj.ver || (obj.upAt ? verOf(obj) : "");
    var h = histOf(obj).slice();
    if (cur && !unsentVer(cur) && h.indexOf(cur) < 0) h.push(cur);
    obj.hist = h.slice(-HIST_MAX);
    obj.ver = unsentVer(obj.ver) ? obj.ver : nextVer();
  }
  /* 2つの版をくらべる。a がこちら、b が相手。
     "same"＝同じ ／ "mine"＝こちらが新しい ／ "theirs"＝相手が新しい ／ "clash"＝ぶつかった */
  function compareVer(a, b) {
    var va = verOf(a), vb = verOf(b);
    if (va === vb) return "same";
    if (histOf(a).indexOf(vb) >= 0) return "mine";
    if (histOf(b).indexOf(va) >= 0) return "theirs";
    /* 片方が札の無い前からの記録なら、前と同じく時刻でくらべる。
       札を付けてから一度も直していないものに限られるので、長くは続かない */
    if (!a.ver || !b.ver) return Number(b.upAt || 0) > Number(a.upAt || 0) ? "theirs" : "mine";
    return "clash";
  }
  /* 「消した」と記録をくらべる。"dead"＝消えたまま ／ "alive"＝残す ／ "clash"＝ぶつかった */
  function tombVs(t, r) {
    var vr = verOf(r);
    if (!t.ver) return Number(t.upAt || 0) >= Number(r.upAt || 0) ? "dead" : "alive";
    /* 消したことを知ったうえで残した（ぶつかって「残す」を選んだ）記録 */
    if (histOf(r).indexOf(t.ver) >= 0) return "alive";
    /* 消した版そのもの、またはそれより前の版 */
    if (t.del === vr || histOf(t).indexOf(vr) >= 0) return "dead";
    if (!r.ver) return Number(t.upAt || 0) >= Number(r.upAt || 0) ? "dead" : "alive";
    /* 消した版のあとで、別の端末が直していた */
    return "clash";
  }

  /* keep を立てると、すでに書いてある時刻と版をそのまま使う。
     ドライブから降ろしたものを、降ろした時刻で塗り潰さないため */
  function stamp(store, obj, keep) {
    if (!obj || !tracked(store)) return obj;
    if (keep) {
      if (!obj.upAt) { obj.upAt = Date.now(); obj.upBy = obj.upBy || devId(); }
      return obj;
    }
    /* 札は時刻を書き替える前に作る（前からの記録の札は、いまの時刻から作るため） */
    bumpVer(obj);
    obj.upAt = Date.now();
    obj.upBy = devId();
    return obj;
  }

  /* 消したという記録。これが無いと、消したことが相手に伝わらず、
     次に合わせたときに消したはずのものが戻ってきてしまう。
     どの版を消したか（del）も持たせる。消したあとで別の端末が
     直していたら、黙って消さずに聞くため */
  function goneRec(store, id, rec) {
    var g = { id: store + "/" + id, store: store, rid: id, upAt: Date.now(), upBy: devId(), ver: nextVer() };
    if (rec) { g.del = verOf(rec); g.hist = histOf(rec).slice(-HIST_MAX); }
    return g;
  }

  var DB = (function () {
    var NAME = "expo-photo-note", VER = 6, dbp = null;

    function open() {
      if (dbp) return dbp;
      dbp = new Promise(function (res, rej) {
        if (!window.indexedDB) { rej(new Error("このブラウザではデータを保存できません。")); return; }
        var r = indexedDB.open(NAME, VER);
        r.onupgradeneeded = function () {
          var d = r.result;
          if (!d.objectStoreNames.contains("exhibitions")) d.createObjectStore("exhibitions", { keyPath: "id" });
          if (!d.objectStoreNames.contains("brands")) d.createObjectStore("brands", { keyPath: "id" });
          if (!d.objectStoreNames.contains("items")) {
            var s = d.createObjectStore("items", { keyPath: "id" });
            s.createIndex("exId", "exId", { unique: false });
          }
          if (!d.objectStoreNames.contains("blobs")) d.createObjectStore("blobs", { keyPath: "id" });
          if (!d.objectStoreNames.contains("templates")) d.createObjectStore("templates", { keyPath: "id" });
          if (!d.objectStoreNames.contains("gone")) d.createObjectStore("gone", { keyPath: "id" });
          if (!d.objectStoreNames.contains("boards")) d.createObjectStore("boards", { keyPath: "id" });
          /* 見た目の設定。中身は1件だけだが、同期に乗せるために
             ほかと同じ形（id と時刻を持つ記録）で置く */
          if (!d.objectStoreNames.contains("prefs")) d.createObjectStore("prefs", { keyPath: "id" });
          /* v130：同期の前に自動で取る控え（snaps）と、ぶつかった記録（clash）。
             どちらもこの端末だけのもので、同期には乗せない */
          if (!d.objectStoreNames.contains("snaps")) d.createObjectStore("snaps", { keyPath: "id" });
          if (!d.objectStoreNames.contains("clash")) d.createObjectStore("clash", { keyPath: "id" });
        };
        r.onsuccess = function () {
          var d = r.result;
          /* ほかのタブで新しい版が開いたら、こちらは閉じて、次に使うとき開き直す */
          d.onversionchange = function () { try { d.close(); } catch (e) {} dbp = null; };
          res(d);
        };
        r.onerror = function () { rej(r.error); };
        r.onblocked = function () { rej(new Error("ほかのタブでこのアプリが開いています。閉じてからお試しください。")); };
      });
      /* 開けなかったときは、その失敗を覚えたままにしない。次に使うとき、もう一度開きにいく */
      dbp.catch(function () { dbp = null; });
      return dbp;
    }

    /* 消す。同期に乗るものは、消す前の版を読んで「消した」に書き添える */
    function kill(t, store, id) {
      var os = t.objectStore(store);
      if (!tracked(store)) { os.delete(id); return; }
      var g = os.get(id);
      g.onsuccess = function () {
        t.objectStore("gone").put(goneRec(store, id, g.result));
        os.delete(id);
      };
    }

    function run(stores, mode, fn) {
      return open().then(function (d) {
        return new Promise(function (res, rej) {
          var t = d.transaction(stores, mode);
          var out;
          t.oncomplete = function () { res(out); };
          t.onerror = function () { rej(t.error); };
          t.onabort = function () { rej(t.error || new Error("保存を中断しました。")); };
          out = fn(t);
        });
      });
    }

    return {
      all: function (store) {
        var out = [];
        return run([store], "readonly", function (t) {
          t.objectStore(store).openCursor().onsuccess = function (e) {
            var c = e.target.result;
            if (c) { out.push(c.value); c.continue(); }
          };
          return out;
        });
      },
      byEx: function (exId) {
        var out = [];
        return run(["items"], "readonly", function (t) {
          t.objectStore("items").index("exId").openCursor(IDBKeyRange.only(exId)).onsuccess = function (e) {
            var c = e.target.result;
            if (c) { out.push(c.value); c.continue(); }
          };
          return out;
        });
      },
      /* 番号だけを読む。写真の実体まで読み出すと、
         どれが要るか調べるだけで端末の記憶があふれる */
      keys: function (store) {
        var out = [];
        return run([store], "readonly", function (t) {
          t.objectStore(store).openKeyCursor().onsuccess = function (e) {
            var c = e.target.result;
            if (c) { out.push(c.key); c.continue(); }
          };
          return out;
        });
      },
      get: function (store, id) {
        var box = {};
        return run([store], "readonly", function (t) {
          var r = t.objectStore(store).get(id);
          r.onsuccess = function () { box.v = r.result; };
          return box;
        }).then(function (b) { return b.v; });
      },
      /* 普通の保存。触った時刻を今に書き替え、
         「まだ送っていないものがある」と印をつける（上の帯に「未送信あり」が出る）。
         降ろしてきたものを入れる putRaw では知らせない。
         知らせると、受け取るたびに送り返して止まらなくなる */
      put: function (store, obj) {
        return run([store], "readwrite", function (t) { t.objectStore(store).put(stamp(store, obj)); return obj; })
          .then(function (r) { if (tracked(store)) touched(); return r; });
      },
      putMany: function (pairs) {
        var names = [];
        pairs.forEach(function (p) { if (names.indexOf(p[0]) < 0) names.push(p[0]); });
        if (!names.length) return Promise.resolve();
        return run(names, "readwrite", function (t) {
          pairs.forEach(function (p) { t.objectStore(p[0]).put(stamp(p[0], p[1])); });
        }).then(function (r) {
          if (pairs.some(function (p) { return tracked(p[0]); })) touched();
          return r;
        });
      },
      /* よそから降ろしたものを、書いてある時刻のまま入れる */
      putRaw: function (store, obj) {
        return run([store], "readwrite", function (t) { t.objectStore(store).put(stamp(store, obj, true)); return obj; });
      },
      putManyRaw: function (pairs) {
        var names = [];
        pairs.forEach(function (p) { if (names.indexOf(p[0]) < 0) names.push(p[0]); });
        if (!names.length) return Promise.resolve();
        return run(names, "readwrite", function (t) {
          pairs.forEach(function (p) { t.objectStore(p[0]).put(stamp(p[0], p[1], true)); });
        });
      },
      del: function (store, id) {
        var names = tracked(store) ? [store, "gone"] : [store];
        return run(names, "readwrite", function (t) { kill(t, store, id); })
          .then(function (r) { if (tracked(store)) touched(); return r; });
      },
      delMany: function (pairs) {
        var names = [];
        pairs.forEach(function (p) { if (names.indexOf(p[0]) < 0) names.push(p[0]); });
        if (!names.length) return Promise.resolve();
        var any = pairs.some(function (p) { return tracked(p[0]); });
        if (any) names.push("gone");
        return run(names, "readwrite", function (t) {
          pairs.forEach(function (p) { kill(t, p[0], p[1]); });
        }).then(function (r) { if (any) touched(); return r; });
      },
      /* よそから届いた「消した」を、その時刻のまま効かせる。
         ここで今の時刻を打つと、消した順番が狂う */
      dropRaw: function (pairs, tombs) {
        var names = ["gone"];
        pairs.forEach(function (p) { if (names.indexOf(p[0]) < 0) names.push(p[0]); });
        return run(names, "readwrite", function (t) {
          pairs.forEach(function (p) { t.objectStore(p[0]).delete(p[1]); });
          (tombs || []).forEach(function (g) { t.objectStore("gone").put(g); });
        });
      },
      wipe: function () {
        return run(["exhibitions", "brands", "items", "blobs", "gone", "boards", "templates", "prefs", "snaps", "clash"], "readwrite", function (t) {
          t.objectStore("snaps").clear();
          t.objectStore("clash").clear();
          t.objectStore("templates").clear();
          t.objectStore("prefs").clear();
          t.objectStore("boards").clear();
          t.objectStore("exhibitions").clear();
          t.objectStore("brands").clear();
          t.objectStore("items").clear();
          t.objectStore("blobs").clear();
          t.objectStore("gone").clear();
        });
      }
    };
  })();

  /* ============================================================
     ZIP（書き出し・読み込み。圧縮なしの格納方式だけ扱う）
     ============================================================ */
  var CRC = (function () {
    var t = new Uint32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return function (u8) {
      var c = 0xFFFFFFFF;
      for (var i = 0; i < u8.length; i++) c = t[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
      return (c ^ 0xFFFFFFFF) >>> 0;
    };
  })();

  function dosTime(d) {
    return ((d.getHours() << 11) | (d.getMinutes() << 5) | (Math.floor(d.getSeconds() / 2))) & 0xFFFF;
  }
  function dosDate(d) {
    return (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xFFFF;
  }

  /* entries: [{name, u8, date}] → Blob */
  function zipWrite(entries) {
    var parts = [], central = [], offset = 0;
    var enc = new TextEncoder();

    entries.forEach(function (e) {
      var name = enc.encode(e.name);
      var crc = CRC(e.u8), size = e.u8.length;
      var d = e.date || new Date();
      var h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true);
      h.setUint16(4, 20, true);
      h.setUint16(6, 0x0800, true);     /* ファイル名はUTF-8 */
      h.setUint16(8, 0, true);          /* 無圧縮 */
      h.setUint16(10, dosTime(d), true);
      h.setUint16(12, dosDate(d), true);
      h.setUint32(14, crc, true);
      h.setUint32(18, size, true);
      h.setUint32(22, size, true);
      h.setUint16(26, name.length, true);
      h.setUint16(28, 0, true);
      parts.push(new Uint8Array(h.buffer), name, e.u8);

      var c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true);
      c.setUint16(4, 20, true);
      c.setUint16(6, 20, true);
      c.setUint16(8, 0x0800, true);
      c.setUint16(10, 0, true);
      c.setUint16(12, dosTime(d), true);
      c.setUint16(14, dosDate(d), true);
      c.setUint32(16, crc, true);
      c.setUint32(20, size, true);
      c.setUint32(24, size, true);
      c.setUint16(28, name.length, true);
      c.setUint32(42, offset, true);
      central.push(new Uint8Array(c.buffer), name);

      offset += 30 + name.length + size;
    });

    var cbytes = 0;
    central.forEach(function (u) { cbytes += u.length; });
    var end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, entries.length, true);
    end.setUint16(10, entries.length, true);
    end.setUint32(12, cbytes, true);
    end.setUint32(16, offset, true);

    return new Blob(parts.concat(central, [new Uint8Array(end.buffer)]), { type: "application/zip" });
  }

  /* Blob → [{name, u8}]（無圧縮の項目だけ読む） */
  function zipRead(buf) {
    var v = new DataView(buf), u8 = new Uint8Array(buf), dec = new TextDecoder();
    var eocd = -1;
    for (var i = u8.length - 22; i >= 0 && i > u8.length - 66000; i--) {
      if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error("バックアップのファイルとして読めませんでした。");
    var count = v.getUint16(eocd + 10, true), pos = v.getUint32(eocd + 16, true);
    var out = [];
    for (var n = 0; n < count; n++) {
      if (v.getUint32(pos, true) !== 0x02014b50) break;
      var method = v.getUint16(pos + 10, true);
      var size = v.getUint32(pos + 24, true);
      var nlen = v.getUint16(pos + 28, true);
      var elen = v.getUint16(pos + 30, true);
      var clen = v.getUint16(pos + 32, true);
      var lho = v.getUint32(pos + 42, true);
      var name = dec.decode(u8.subarray(pos + 46, pos + 46 + nlen));
      if (method === 0) {
        var lnlen = v.getUint16(lho + 26, true), lelen = v.getUint16(lho + 28, true);
        var start = lho + 30 + lnlen + lelen;
        out.push({ name: name, u8: u8.subarray(start, start + size) });
      } else if (!/\/$/.test(name)) {
        /* フォルポが書き出すZIPは圧縮しない。圧縮されたものは、ほかのアプリで作り直したZIP。
           黙って飛ばすと「読み込めたのに中身が足りない」になるので、はっきり断る */
        throw new Error("このZIPは圧縮されているため読み込めません。フォルポで書き出したZIPをそのまま使ってください。");
      }
      pos += 46 + nlen + elen + clen;
    }
    return out;
  }

  /* 書き出したものを渡す。
     指で使う端末では共有シートを開く（メール・LINE・AirDropへ）。
     パソコンではそのまま保存する。Mac の共有シートには
     「保存」が無く、いったんメモやメールに送るしかないため */
  function handOver(blob, filename) {
    var f = new File([blob], filename, { type: blob.type });
    if (!onDesktop() && navigator.canShare && navigator.canShare({ files: [f] })) {
      return navigator.share({ files: [f], title: filename })
        .then(function () { return "shared"; })
        .catch(function (e) {
          if (e && e.name === "AbortError") return "cancel";
          return download(blob, filename);
        });
    }
    return Promise.resolve(download(blob, filename));
  }
  function download(blob, filename) {
    var u = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = u; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(u); }, 30000);
    return "downloaded";
  }

  /* ============================================================
     置き場所（チームで使うための土台）
     ------------------------------------------------------------
     フォルダを何人かで使うには、間に立つ置き場所が要る。
     いまはGoogleドライブに置いているが、あとで自前のサーバーに
     替えたくなったときのために、外とのやりとりはぜんぶ
     この Shelf を通す。画面側は下の決まった呼び出ししか
     使わないので、中身を入れ替えても画面は直さなくていい。

       Shelf.linked()    つないであるか
       Shelf.link()      つなぐ（相手に許可画面が出る）
       Shelf.unlink()    つなぎを切る
       Shelf.who()       つないだ人の名前
       Shelf.newRoom()   フォルダを1つ作る
       Shelf.room()      中にフォルダを1つ。あれば作らず、その番号を返す
       Shelf.put()       1件置く
       Shelf.get()       1件取る
       Shelf.list()      中に何があるか
       Shelf.drop()      1件消す
       Shelf.invite()    招くためのリンクを作る
     ============================================================ */

  /* Googleに登録したフォルポの名札。公開されている前提の値なので、
     ここに書いてあって問題ない。対になる「シークレット」は使わない */
  var G_ID = "1016605740338-ilj0tn76ll6q23gepb7aer4ndi4h4d2i.apps.googleusercontent.com";

  /* 「このアプリが作ったファイルだけ触れる」いちばん狭い権限。
     これより広げると相手のドライブ全部が見えてしまううえ、
     Googleの有料の審査も要るようになる */
  var G_SCOPE = "https://www.googleapis.com/auth/drive.file";

  /* 合鍵は画面を閉じれば消える。端末に書き残さない。
     残しておくと、端末を借りた人がそのまま使えてしまう */
  var gTok = null, gTokUntil = 0, gClient = null, gName = "";

  function gScript() {
    if (window.google && google.accounts && google.accounts.oauth2) return Promise.resolve();
    return new Promise(function (ok, ng) {
      var s = document.createElement("script");
      s.src = "https://accounts.google.com/gsi/client";
      s.async = true;
      s.onload = function () { ok(); };
      s.onerror = function () { ng(new Error("Googleに接続できませんでした。通信を確かめてください。")); };
      document.head.appendChild(s);
    });
  }

  /* quiet を true にすると、許可画面を出さずに合鍵だけ取り直す。
     一度つないだ人が、次に開いたときに何も押さずに済むように */
  /* 黙って取り直すとき、Googleから返事が来ないことがある。
     iPhoneをアプリとして開いているときに起きやすく、
     待ち続けると、同期そのものが「接続しています…」のまま
     永久に止まる。上限を決めて、来なければあきらめる */
  var G_WAIT_QUIET = 12000, G_WAIT_ASK = 120000;
  /* 黙って取り直せなかった時刻。しばらくは、黙って取り直す道を飛ばす。
     押したのに12秒待たされる、ということがないように */
  var gQuietDead = 0;

  /* いま頼んでいる最中の合鍵。待ち合わせに使う */
  var gWait = { quiet: null, ask: null };

  function gKey(quiet) {
    if (gTok && Date.now() < gTokUntil) return Promise.resolve(gTok);
    /* 同じ合鍵を二人で取りにいかせない。Googleの窓口は1つしかなく、
       重ねて頼むと、先に頼んだほうの返事が迷子になって戻ってこない。
       2本同時に問い合わせたときに「接続しています…」で固まるのは、これが原因 */
    var slot = quiet ? "quiet" : "ask";
    if (gWait[slot]) return gWait[slot];
    var p = gKeyNow(quiet);
    gWait[slot] = p;
    function clear() { if (gWait[slot] === p) gWait[slot] = null; }
    p.then(clear, clear);
    return p;
  }

  function gKeyNow(quiet) {
    return gScript().then(function () {
      return new Promise(function (ok, ng) {
        var done = false, timer = null;
        function win(t) { if (done) return; done = true; clearTimeout(timer); ok(t); }
        function lose(e) { if (done) return; done = true; clearTimeout(timer); ng(e); }
        if (!gClient) {
          gClient = google.accounts.oauth2.initTokenClient({
            client_id: G_ID, scope: G_SCOPE, callback: function () {}
          });
        }
        gClient.callback = function (res) {
          if (!res || res.error) {
            /* 黙って取り直そうとして断られただけなら、まだ手はある */
            return lose(new Error(quiet ? "quiet" : "許可が下りませんでした。"));
          }
          gTok = res.access_token;
          gTokUntil = Date.now() + ((res.expires_in || 3600) - 60) * 1000;
          win(gTok);
        };
        timer = setTimeout(function () {
          /* 待っている間に、別の頼みで合鍵が取れていることがある。
             （同期を押し直したときの取り直しなど）
             それなら、ここは転ばずにその合鍵をそのまま返す。
             転ばせてしまうと、せっかく取れたのに同期が死ぬ */
          if (gTok && Date.now() < gTokUntil) return win(gTok);
          if (quiet) gQuietDead = Date.now();
          lose(new Error(quiet ? "quiet"
            : "Googleから返事がありませんでした。通信を確かめて、もう一度お試しください。"));
        }, quiet ? G_WAIT_QUIET : G_WAIT_ASK);
        try {
          var opt = { prompt: quiet ? "" : "consent" };
          /* 前に選んだアカウントを伝えると、選び直しの画面が出ない。
             これが無いと、つないであっても毎回聞かれる */
          var who = recall("gacct");
          if (quiet && who) opt.hint = who;
          gClient.requestAccessToken(opt);
        } catch (e) { lose(e); }
      });
    });
  }

  /* Googleへの問い合わせ。合鍵を添えて、返事が変なら日本語にして投げ直す */
  /* この数が0より大きい間は、許可画面を出さない。
     触ってもいないのに許可画面が出てくると、何事かと驚く。
     入れ子になっても困らないよう、数で持つ */
  var noPrompt = 0;
  function hush(run) {
    noPrompt++;
    function done() { noPrompt--; }
    return run().then(function (v) { done(); return v; },
                      function (e) { done(); throw e; });
  }

  /* 返事が来ない通信を、いつまでも待たない。
     1本でも宙ぶらりんになると、同期が丸ごと止まってしまう */
  var NET_WAIT = 60000;
  function netFetch(url, opt, ms) {
    opt = opt || {};
    var ac = null;
    try { ac = new AbortController(); opt.signal = ac.signal; } catch (e) {}
    return new Promise(function (ok, ng) {
      var over = setTimeout(function () {
        try { if (ac) ac.abort(); } catch (e) {}
        ng(new Error("通信が返ってきませんでした。電波の届くところで、もう一度お試しください。"));
      }, ms || NET_WAIT);
      fetch(url, opt).then(function (r) { clearTimeout(over); ok(r); },
                           function (e) { clearTimeout(over); ng(e); });
    });
  }

  function gCall(url, opt) {
    opt = opt || {};
    var dead = Date.now() - gQuietDead < 60000;
    var key = (quietSync || noPrompt) ? gKey(true)
      : (dead ? gKey(false) : gKey(true).catch(function () { return gKey(false); }));
    return key.then(function (t) {
      var h = opt.headers || {};
      h.Authorization = "Bearer " + t;
      opt.headers = h;
      return netFetch(url, opt);
    }).then(function (r) {
      if (r.status === 401 || r.status === 403) {
        gTok = null;
        throw new Error("ログインが切れました。" + meWhere() + "から、もう一度ログインしてください。");
      }
      if (!r.ok) throw new Error("Googleが受け付けませんでした（" + r.status + "）。");
      return r.status === 204 ? null : r.json();
    });
  }

  /* ドライブに置くものの名前。画面には「フォルポ」と出すが、
     フォルダ名とファイル名は英字にしておく。ほかのアプリやパソコンからも
     見えるところなので、英字のほうが扱いが素直 */
  var ROOT_NAME = "Folpo";
  var OLD_ROOT = "Rawpo";   /* 前の名前。すでに使っている人のために残す */

  var DRIVE = "https://www.googleapis.com/drive/v3/files";
  var DRIVE_UP = "https://www.googleapis.com/upload/drive/v3/files";

  var Shelf = {
    name: "drive",

    linked: function () { return recall("linked") === "1"; },
    /* 名前は端末に覚えておく。覚えていないと、画面を開くたびに
       Googleへ聞きに行くことになり、そのたびに許可画面が出る */
    who: function () { return gName || recall("gacct") || ""; },

    link: function () {
      return gKey(false).then(function () {
        remember("linked", "1");
        return Shelf.refresh();
      });
    },

    /* 名前を取り直す。許可画面は出さない。
       取れなければ、覚えてある名前のままでかまわない */
    refresh: function () {
      return gKey(true).then(function (t) {
        return netFetch("https://www.googleapis.com/drive/v3/about?fields=user",
          { headers: { Authorization: "Bearer " + t } }, 20000);
      }).then(function (r) { return r.ok ? r.json() : null; }).then(function (a) {
        var n = (a && a.user && (a.user.emailAddress || a.user.displayName)) || "";
        if (n) { gName = n; remember("gacct", n); }
        return Shelf.who();
      }).catch(function () { return Shelf.who(); });
    },

    unlink: function () {
      var t = gTok;
      gTok = null; gTokUntil = 0; gName = "";
      remember("linked", "");
      remember("gacct", "");
      /* Google側でも合鍵を無効にしておく。切ったつもりが
         生きている、という状態を残さない */
      if (t && window.google && google.accounts && google.accounts.oauth2) {
        try { google.accounts.oauth2.revoke(t, function () {}); } catch (e) {}
      }
      return Promise.resolve();
    },

    /* フォルダを1つ作る。返ってくるのはその番号 */
    newRoom: function (name) {
      return gCall(DRIVE + "?fields=id", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: name,
          mimeType: "application/vnd.google-apps.folder"
        })
      }).then(function (r) { return r.id; });
    },

    /* 名前が「フォルポ」のフォルダを、古い順に全部。
       二台が別々に初めて使うと、それぞれが自分のフォルダを作ってしまう。
       そうなると片方の記録がもう片方から一生見えないので、
       どの端末も「いちばん古いもの」に寄せる決まりにしてある */
    roots: function () {
      /* 前の名前（Rawpo）で作ったフォルダも拾う。拾わないと、
         名前を変えた日に同期先を見失って、まっさらから始まってしまう。
         名前ごとに1回ずつ引く。1本のまとめ書きにすると、
         問い合わせの書き方しだいで取りこぼすことがある */
      /* ここで転んだぶんを飲み込んではいけない。
         「探したが無かった」と「探せなかった」は別のことで、
         取り違えると、置き場があるのに新しく作ってしまう。
         合鍵が取れなかっただけで二つめのフォルダが生まれ、
         端末ごとに別の場所へ溜まる——という事故の元になっていた */
      function byName(nm) {
        var q = encodeURIComponent(
          "mimeType='application/vnd.google-apps.folder' and name='" + nm + "' and trashed=false");
        var f = encodeURIComponent("files(id,name,createdTime)");
        return gCall(DRIVE + "?q=" + q + "&fields=" + f + "&orderBy=createdTime&pageSize=100")
          .then(function (r) { return r.files || []; });
      }
      return Promise.all([byName(ROOT_NAME), byName(OLD_ROOT)]).then(function (two) {
        var all = two[0].concat(two[1]);
        /* 古い順に並べ直す。どの端末も「いちばん古いもの」に寄せる */
        all.sort(function (a, b) {
          return String(a.createdTime || "").localeCompare(String(b.createdTime || ""));
        });
        return all;
      });
    },

    /* 古い名前のフォルダを、新しい名前に改めてもらう。
       中身はそのまま。番号が変わらないので、同期も続く */
    rename: function (fileId, name) {
      return gCall(DRIVE + "/" + fileId + "?fields=id,name", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: name })
      });
    },

    /* フォルポ の置き場所。無ければ作る。
       番号は控えるが、控えを頼りにはしない。毎回いちばん古いものを見にいく。
       控えだけで動かしていたせいで、二つのフォルダに分かれたまま
       どちらの端末も気づけない、ということが起きていた */
    root: function () {
      var had = recall("driveRoot");
      function born() {
        return Shelf.newRoom(ROOT_NAME).then(function (id) {
          remember("driveRoot", id);
          return id;
        });
      }
      return Shelf.roots().then(function (files) {
        if (files.length) {
          var top = files[0], id = top.id;
          /* 前と違うフォルダに移るときは、送った控えを忘れる。
             前の置き場に送った記録は、新しい置き場には無い */
          if (had && had !== id) placeChanged();
          remember("driveRoot", id);
          /* 古い名前のままなら、ここで改める。番号は変わらないので
             中身も同期も、そのまま続く。しくじっても使い続けられる */
          if (top.name === OLD_ROOT) {
            return Shelf.rename(id, ROOT_NAME).then(function () { return id; },
                                                    function () { return id; });
          }
          return id;
        }
        if (!had) return born();
        /* 探して出てこないのに控えがある。捨てられたのか、
           たまたま返らなかったのか。確かめてから作り直す */
        return gCall(DRIVE + "/" + had + "?fields=id,trashed").then(function (r) {
          if (r && r.id && !r.trashed) return r.id;
          throw new Error("消えています");
        }).catch(function () { remember("driveRoot", ""); return born(); });
      }, function (e) {
        /* 一覧が引けないだけなら、控えで続ける。
           控えも無いなら、ここで新しく作ってはいけない。
           あとで引けたときに、ちゃんと向こうの置き場が見つかる */
        if (had) return had;
        throw e;
      });
    },

    /* 中にある同じ名前のフォルダを、古い順に全部。作りはしない。
       いつの間にか二つできていることがあり、片方にだけ
       入っているものが見えなくなるのを防ぐために使う */
    rooms: function (parentId, name) {
      var q = encodeURIComponent("'" + parentId + "' in parents and mimeType='application/vnd.google-apps.folder'"
        + " and name='" + String(name).replace(/'/g, "\\'") + "' and trashed=false");
      var f = encodeURIComponent("files(id,createdTime)");
      return gCall(DRIVE + "?q=" + q + "&fields=" + f + "&orderBy=createdTime&pageSize=100")
        .then(function (r) {
          return (r.files || []).map(function (x) { return x.id; });
        });
    },

    /* 中にフォルダを1つ。すでにあれば作らない。
       押すたびに同じ名前のフォルダが並んでいかないように */
    room: function (parentId, name) {
      var q = encodeURIComponent("'" + parentId + "' in parents and mimeType='application/vnd.google-apps.folder'"
        + " and name='" + String(name).replace(/'/g, "\\'") + "' and trashed=false");
      return gCall(DRIVE + "?q=" + q + "&fields=files(id)&orderBy=createdTime&pageSize=10").then(function (r) {
        /* 同じ名前が二つあっても、どの端末も古いほうを選ぶ */
        if (r.files && r.files.length) return r.files[0].id;
        return gCall(DRIVE + "?fields=id", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: name, parents: [parentId],
            mimeType: "application/vnd.google-apps.folder"
          })
        }).then(function (x) { return x.id; });
      });
    },

    /* ごみ箱へ移す。ドライブのごみ箱から30日は戻せる */
    trash: function (fileId) {
      return gCall(DRIVE + "/" + fileId + "?fields=id", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ trashed: true })
      });
    },

    /* ファイルに短いメモを添える（中身は変えない） */
    describe: function (fileId, text) {
      return gCall(DRIVE + "/" + fileId + "?fields=id", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ description: text || "" })
      });
    },

    /* 同じ名前のものを探す。あれば入れ替え、無ければ置く。
       押すたびに増えていかないように */
    find: function (roomId, name) {
      var q = encodeURIComponent("'" + roomId + "' in parents and name='"
        + String(name).replace(/'/g, "\\'") + "' and trashed=false");
      var f = encodeURIComponent("files(id,name,size,modifiedTime,createdTime)");
      return gCall(DRIVE + "?q=" + q + "&fields=" + f + "&orderBy=createdTime&pageSize=10")
        .then(function (r) { return (r.files || [])[0] || null; });
    },

    save: function (roomId, name, blob) {
      return Shelf.find(roomId, name).then(function (f) {
        if (!f) return Shelf.put(roomId, name, blob);
        return gCall(DRIVE_UP + "/" + f.id + "?uploadType=media&fields=id,modifiedTime",
                     { method: "PATCH", body: blob });
      });
    },

    /* 1件置く。写真もメモも、1件＝1ファイルにする。
       別々のファイルなら、2人が同時に足してもぶつからない */
    put: function (roomId, name, blob) {
      var meta = { name: name, parents: [roomId] };
      var fd = new FormData();
      fd.append("metadata", new Blob([JSON.stringify(meta)], { type: "application/json" }));
      fd.append("file", blob);
      return gCall(DRIVE_UP + "?uploadType=multipart&fields=id,modifiedTime", {
        method: "POST", body: fd
      });
    },

    get: function (fileId) {
      return gKey(true).catch(function () { return gKey(false); }).then(function (t) {
        return netFetch(DRIVE + "/" + fileId + "?alt=media",
                        { headers: { Authorization: "Bearer " + t } });
      }).then(function (r) {
        if (!r.ok) throw new Error("取り出せませんでした（" + r.status + "）。");
        return r.blob();
      });
    },

    /* 中にあるものを並べる。1000件で切れるので、続きがあれば追う。
       写真はすぐ1000件を超えるため、ここで止まると取りこぼす */
    list: function (roomId) {
      var out = [];
      function page(tok) {
        var q = encodeURIComponent("'" + roomId + "' in parents and trashed=false");
        var f = encodeURIComponent("nextPageToken,files(id,name,size,modifiedTime,createdTime,description,lastModifyingUser/displayName)");
        return gCall(DRIVE + "?q=" + q + "&fields=" + f + "&pageSize=1000"
          + (tok ? "&pageToken=" + encodeURIComponent(tok) : "")).then(function (r) {
          (r.files || []).forEach(function (x) {
            out.push({
              fileId: x.id, name: x.name, size: Number(x.size || 0),
              at: Date.parse(x.modifiedTime || 0) || 0,
              /* 作られた時刻。同じ名前のものが重なったとき、
                 どれが本体かは Shelf.find と同じ決め方で選ぶ */
              madeAt: Date.parse(x.createdTime || 0) || 0,
              /* セーブのスロット名など、ファイルに添えた短いメモ */
              note: x.description || "",
              by: (x.lastModifyingUser && x.lastModifyingUser.displayName) || ""
            });
          });
          if (r.nextPageToken) return page(r.nextPageToken);
          return out;
        });
      }
      return page(null);
    },

    /* いくつかのフォルダの中身を、まとめて並べる。
       同じ名前のフォルダが二つあるときは、両方を見る */
    listMany: function (ids) {
      var out = [];
      function step(i) {
        if (i >= ids.length) return Promise.resolve(out);
        return Shelf.list(ids[i]).then(function (rows) {
          rows.forEach(function (r) { out.push(r); });
          return step(i + 1);
        });
      }
      return step(0);
    },

    drop: function (fileId) {
      return gCall(DRIVE + "/" + fileId, { method: "DELETE" });
    },

    /* 招くためのリンク。リンクを知っている人が書き込める状態にする */
    invite: function (roomId) {
      return gCall(DRIVE + "/" + roomId + "/permissions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: "writer", type: "anyone" })
      }).then(function () {
        return location.origin + location.pathname + "#join=" + roomId;
      });
    }
  };

  /* ============================================================
     テンプレートと配色
     ============================================================ */
  var DEF_L = "フォルダ";

  /* よく使う組み合わせ。ここに無いものは利用者が自分で作れる */
  var TEMPLATES = [
    { id: "b1", k: "会議",   name: "会議_「日付」",   form: "決まったこと：\n宿題：\n担当：" },
    { id: "b2", k: "取材",   name: "取材_「日付」",   form: "素材：\n価格：\n担当者の話：" },
    { id: "b3", k: "グルメ", name: "グルメ_「日付」", form: "店名：\n品名：\n価格：\nまた行きたいか：" },
    { id: "b4", k: "旅行",   name: "旅行_「日付」",   form: "行き方：\n時間帯：\n次に行くなら：" },
    { id: "b5", k: "フリー", name: "",                form: "" }
  ];
  /* 最初から入っているものかどうか */
  function isBuiltIn(t) { return !!t && /^b\d+$/.test(t.id || ""); }

  /* 「日付」などを実際の値に置き換える。古い {日付} 書きも受け付ける */
  function fillPattern(s) {
    var d = new Date();
    var ym = d.getFullYear() + "-" + pad2(d.getMonth() + 1);
    return String(s || "")
      .replace(/[「{]日付[」}]/g, today())
      .replace(/[「{]年月[」}]/g, ym);
  }
  var userTpl = [];          /* 自分で作ったもの */
  var tplOrder = [];         /* 並び順（idの並び） */
  var tplHidden = [];        /* 消したもの（最初から入っているものも消せる） */
  var TPL_PREF = "__tplpref";   /* 並び順の覚え書き。テンプレートと一緒にバックアップされる */

  /* 表示するテンプレート。消したものを除き、決めた順に並べる */
  function allTemplates() {
    var pool = TEMPLATES.concat(userTpl).filter(function (t) {
      return tplHidden.indexOf(t.id) < 0;
    });
    var seat = {};
    pool.forEach(function (t) { seat[t.id] = t; });
    var out = [];
    tplOrder.forEach(function (id) { if (seat[id]) { out.push(seat[id]); delete seat[id]; } });
    pool.forEach(function (t) { if (seat[t.id]) out.push(t); });
    return out;
  }
  function tplById(id) {
    var a = TEMPLATES.concat(userTpl);
    for (var i = 0; i < a.length; i++) if (a[i].id === id) return a[i];
    return null;
  }
  function saveTplPref() {
    return DB.put("templates", {
      id: TPL_PREF, pref: true, order: tplOrder.slice(), hidden: tplHidden.slice()
    }).catch(function () {});
  }

  /* 見本の丸は、地の色と差し色の二色で見せる。
     並びは白→灰→墨→砂→栗→山吹→柿→臙脂→藤→藍→浅葱→ミントの順。
     6つずつ2段に収まる */
  var PALETTES = [
    { k: "shiro",    name: "White",     bg: "#F2F1EC", dot: "#C2453A" },
    { k: "hai",      name: "Gray",      bg: "#C4C6C7", dot: "#C2553A" },
    { k: "sumi",     name: "Black",     bg: "#1C1D1F", dot: "#F07A5F" },
    { k: "suna",     name: "Beige",     bg: "#E5D8C2", dot: "#4A6F8C" },
    { k: "kuri",     name: "Brown",     bg: "#C9A98C", dot: "#3D6B63" },
    { k: "yamabuki", name: "Amber",     bg: "#EDD6A2", dot: "#2F5F7A" },
    { k: "kaki",     name: "Apricot",   bg: "#F3C5AA", dot: "#2C6659" },
    { k: "enji",     name: "Rose",      bg: "#E3C0C4", dot: "#2E6B5D" },
    { k: "fuji",     name: "Lavender",  bg: "#CFC6E6", dot: "#C46B2C" },
    { k: "ai",       name: "Indigo",    bg: "#B9C6E4", dot: "#DE5F2B" },
    { k: "asagi",    name: "Teal",      bg: "#A9D7DE", dot: "#E2622C" },
    { k: "mint",     name: "Mint",      bg: "#A9DDC8", dot: "#F0501E" }
  ];

  /* ============================================================
     状態
     ============================================================ */
  var exs = [], items = [];
  /* 画面は2階層。"shelf" が棚（フォルダが並ぶ）、"folder" がその中身 */
  var screen = "shelf";
  var curCat = "all", shelfTag = "";
  var shelfView = "sq";   /* 棚の並べ方。"sq"（正方形）が既定。"list" で行になる */
  var curEx = null, curTag = "all", favOnly = false, query = "", viewMode = "grid";
  /* 並び順は3つ。古い順＝撮った順 */
  /* 選んでまとめて操作するとき。長押しで入る */
  var picking = false, picked = {};
  function pickedIds() { return Object.keys(picked).filter(function (k) { return picked[k]; }); }
  function pickCount() { return pickedIds().length; }

  var SORTS = [
    { k: "new", t: "新しい順" },
    { k: "old", t: "古い順" },
    { k: "fav", t: "★から" },
    { k: "mine", t: "自分の順" }
  ];
  var sortMode = "old";
  /* 「自分の順」は、フォルダの中でも棚でも使える。
     棚では、長押しで動かしたフォルダの並びがこれになる */
  function sortList() { return SORTS; }
  function sortLabel() {
    for (var i = 0; i < SORTS.length; i++) if (SORTS[i].k === sortMode) return SORTS[i].t;
    return SORTS[0].t;
  }
  function sortItems(a) {
    var out = a.slice();
    if (sortMode === "mine") {
      /* 自分で並べた順。まだ番号のないものは、撮った順で後ろにつける */
      out.sort(function (x, y) {
        var a = typeof x.ord === "number" ? x.ord : Infinity;
        var b = typeof y.ord === "number" ? y.ord : Infinity;
        return (a - b) || ((x.createdAt || 0) - (y.createdAt || 0));
      });
    } else if (sortMode === "fav") {
      out.sort(function (x, y) {
        return ((y.fav ? 1 : 0) - (x.fav ? 1 : 0)) || ((y.createdAt || 0) - (x.createdAt || 0));
      });
    } else if (sortMode === "new") {
      out.sort(function (x, y) { return (y.createdAt || 0) - (x.createdAt || 0); });
    } else {
      out.sort(function (x, y) { return (x.createdAt || 0) - (y.createdAt || 0); });
    }
    return out;
  }
  /* フォルダは日付で。★からのときは★の多いフォルダが上 */
  function sortFolders(a, favs) {
    var out = a.slice();
    function byDate(x, y, desc) {
      var d = String(x.date || "").localeCompare(String(y.date || ""));
      if (!d) d = (x.createdAt || 0) - (y.createdAt || 0);
      return desc ? -d : d;
    }
    if (sortMode === "mine") {
      /* 自分で並べた順。まだ番号のないものは、日付順で後ろにつける */
      out.sort(function (x, y) {
        var a = typeof x.ord === "number" ? x.ord : Infinity;
        var b = typeof y.ord === "number" ? y.ord : Infinity;
        return (a - b) || byDate(x, y, false);
      });
    } else if (sortMode === "fav") {
      out.sort(function (x, y) {
        return ((favs[y.id] || 0) - (favs[x.id] || 0)) || byDate(x, y, true);
      });
    } else if (sortMode === "old") {
      out.sort(function (x, y) { return byDate(x, y, false); });
    } else {
      out.sort(function (x, y) { return byDate(x, y, true); });
    }
    return out;
  }
  var urlCache = {}, paintSeq = 0, booted = false;
  var browseAll = null;   /* 全フォルダのアイテム。さがす画面と候補で使う */
  var deferredInstall = null;

  function remember(k, v) { try { localStorage.setItem("expo." + k, v); } catch (e) {} }
  function recall(k) { try { return localStorage.getItem("expo." + k); } catch (e) { return null; } }

  /* 入れものの呼び方は「フォルダ」でひとつに揃える。
     古い版では中身に合わせて呼び名を変えていたが、
     「新しいゲーム」のように、その種類しか作れないように見えてしまっていた */
  function LL() { return DEF_L; }
  /* フォルダが入っているカテゴリ（フォルダの上位の棚）。無ければ空 */
  function catOf(ex) { var e = ex || exById(curEx); return (e && e.cat) || ""; }
  /* いま在るカテゴリを、使われている順に並べて返す */
  function allCats() {
    var seen = {}, out = [];
    exs.forEach(function (e) {
      var c = (e.cat || "").trim();
      if (c && !seen[c]) { seen[c] = 1; out.push(c); }
    });
    out.sort(function (a, b) { return a.localeCompare(b, "ja"); });
    return out;
  }
  /* 1件ごとのメモは空から始める。
     テンプレートの中身は、フォルダの「ひとことメモ」に入れるようにした（v113） */
  function memoForm() { return ""; }
  function memoHint(ex) {
    return memoForm(ex);
  }

  /* ============================================================
     写真に付ける項目の「型」（v128）
     ------------------------------------------------------------
     展示会で撮った1枚に、価格・カラー…を書き込めるようにする。
     項目の並びはここだけに書く。別の仕事（たとえば不動産の内見）に
     使うときは、型をもう1つ足して、フォルダの type で選ぶ。
     値は item.fields に { 項目のk: 文字 } で入れ、空の項目は持たない。
     type の無いフォルダは展示会の型として扱う（前からのデータは書き換えない）。
     ブランドは、前から「タグ」で持っているので、ここには入れない
     ============================================================ */
  var TYPES = {
    expo: { name: "展示会", fields: [
      { k: "mark", t: "評価", kind: "pick", opts: [{ k: "like", t: "気になる" }, { k: "call", t: "要連絡" }] },
      { k: "price", t: "価格", mode: "decimal" },
      { k: "color", t: "カラー" },
      { k: "size", t: "サイズ" },
      { k: "due", t: "納期" },
      { k: "moq", t: "最小ロット", mode: "numeric" },
      { k: "contact", t: "担当者" }
    ] }
  };
  function typeOf(ex) { return TYPES[(ex && ex.type) || "expo"] || TYPES.expo; }
  function fieldsOf(it) { return (it && it.fields) || {}; }
  /* 探すときに拾う文字。評価は「要連絡」のような言葉で拾えるようにする */
  function fieldText(it) {
    var f = fieldsOf(it), out = [];
    typeOf(exById(it && it.exId)).fields.forEach(function (d) {
      var v = f[d.k];
      if (!v) return;
      if (d.opts) d.opts.forEach(function (o) { if (o.k === v) out.push(o.t); });
      else out.push(v);
    });
    return out.join(" ");
  }
  /* 項目を1行の文に。「評価：要連絡 ／ 価格：12000」 */
  function fieldLine(it) {
    var f = fieldsOf(it), out = [];
    typeOf(exById(it && it.exId)).fields.forEach(function (d) {
      var v = f[d.k];
      if (!v) return;
      if (d.opts) d.opts.forEach(function (o) { if (o.k === v) out.push(d.t + "：" + o.t); });
      else out.push(d.t + "：" + v);
    });
    return out.join(" ／ ");
  }
  function fieldsHtml(it) {
    var f = fieldsOf(it), ty = typeOf(exById(it.exId));
    var picks = "", cells = "";
    ty.fields.forEach(function (d) {
      if (d.kind === "pick") {
        picks += '<div class="fmarks" role="group" aria-label="' + esc(d.t) + '">'
          + d.opts.map(function (o) {
              return '<button type="button" class="fmark ' + o.k + '" data-fk="' + d.k + '" data-fv="' + o.k + '"'
                + ' aria-pressed="' + (f[d.k] === o.k) + '">' + esc(o.t) + "</button>";
            }).join("") + "</div>";
        return;
      }
      cells += '<label class="fcell"><span>' + esc(d.t) + "</span>"
        + '<input class="inp" data-fk="' + d.k + '"' + (d.mode ? ' inputmode="' + d.mode + '"' : "")
        + ' value="' + esc(f[d.k] || "") + '" autocomplete="off"></label>';
    });
    return '<div class="fields">' + picks + '<div class="fgrid">' + cells + "</div></div>";
  }
  /* 書いたら少し待って保存する。押す印はすぐ保存する。
     put は保存のしかた（写真の画面と、カメラの中のシートで違う） */
  function wireFields(root, it, put) {
    var timer = null;
    /* 打った字はその場でここに控える。保存は少しあとでも、
       その前に画面を閉じられても、控えから保存できる */
    var cur = {};
    Object.keys(fieldsOf(it)).forEach(function (k) { cur[k] = it.fields[k]; });
    function copy() { var f = {}; Object.keys(cur).forEach(function (k) { f[k] = cur[k]; }); return f; }
    function now() { clearTimeout(timer); timer = null; put({ fields: copy() }); }
    Array.prototype.forEach.call(root.querySelectorAll("input[data-fk]"), function (el) {
      el.oninput = function () {
        var k = el.getAttribute("data-fk"), v = el.value.trim();
        if (v) cur[k] = v; else delete cur[k];
        clearTimeout(timer); timer = setTimeout(now, 600);
      };
      el.onkeydown = function (e) { if (e.key === "Enter") { e.preventDefault(); el.blur(); } };
      el.onblur = function () { if (timer) now(); };
    });
    Array.prototype.forEach.call(root.querySelectorAll("button[data-fk]"), function (b) {
      b.onclick = function () {
        var k = b.getAttribute("data-fk"), v = b.getAttribute("data-fv");
        if (cur[k] === v) delete cur[k]; else cur[k] = v;
        Array.prototype.forEach.call(root.querySelectorAll('button[data-fk="' + k + '"]'), function (x) {
          x.setAttribute("aria-pressed", String(cur[k] === x.getAttribute("data-fv")));
        });
        now();
      };
    });
    /* 閉じる前に呼ぶ。書きかけを取りこぼさない */
    return { flush: function () { if (timer) now(); } };
  }

  /* 声で入れる。文字起こしは端末のキーボードのマイクに任せる。
     アプリが自分で録って送る仕組みにすると、声がよその会社へ渡るため。
     ここではメモ欄の最後にカーソルを置いて、キーボードを出すだけ */
  function voiceBtn(id) {
    return '<button type="button" class="voicebtn" id="' + id + '"><svg><use href="#i-mic"/></svg><span>声で入力</span></button>';
  }
  function wireVoice(id, taId) {
    var b = $(id);
    if (!b) return;
    b.onclick = function () {
      var t = $(taId);
      if (!t) return;
      t.focus();
      try { t.setSelectionRange(t.value.length, t.value.length); } catch (e) {}
      toast("キーボードのマイクを押して話してください");
    };
  }

  /* 見た目の設定。既定値のときは属性を付けない（CSSの素の値がそのまま効く） */
  var LOOK = [
    { key: "theme",   attr: "data-theme",   def: "auto" },
    { key: "palette", attr: "data-palette", def: "mint" },
    { key: "face",    attr: "data-face",    def: "gothic" },
    { key: "radius",  attr: "data-radius",  def: "normal" },
    { key: "density", attr: "data-density", def: "normal" },
    { key: "cols",    attr: "data-cols",    def: "3" }
  ];
  function lookOf(key) {
    for (var i = 0; i < LOOK.length; i++) if (LOOK[i].key === key) return recall(key) || LOOK[i].def;
    return "";
  }
  function applyLook() {
    var r = document.documentElement;
    LOOK.forEach(function (o) {
      var v = recall(o.key) || o.def;
      if (v === o.def) r.removeAttribute(o.attr); else r.setAttribute(o.attr, v);
    });
  }

  /* 同期に乗せる設定。端末ごとに変えたいもの（呼び名・並び順・表示の形）は
     入れない。ここに入れるのは「どの端末で見ても同じであってほしい」もの。
     広告を消したかどうかも、買ったのは端末ではなく人なので入れる */
  /* adfree（広告を消した）は入れない。見た目の勝ち負けで
     広告が出たり消えたりしないよう、別の時刻（adAt）で持つ */
  var PREF_KEYS = ["theme", "palette", "face", "radius", "density", "cols",
                   "bannercol", "bg1col", "bg2col", "bg3col", "pro"];

  /* この端末が、見た目を何も選んでいない状態か。
     色も画像も既定のままなら「まだ何も選んでいない」とみなす */
  function plainLook() {
    var pf = readPrefs();
    if (pf.skins.length) return false;
    for (var i = 0; i < PREF_KEYS.length; i++) {
      if (String(pf[PREF_KEYS[i]] || "")) return false;
    }
    return true;
  }

  /* まだ控えが無ければ、いまの設定で作る。
     ただし二つの場合には作らない。

     ひとつ、何も選んでいない端末。その「ぜんぶ既定値」が、
     もう片方で選んだ設定を上書きしてしまう。

     ふたつ、ほかの端末がすでに控えを置いている場合。だからこれは、
     一度合わせたあとにしか呼ばない。開いた時点で作ってしまうと、
     「きのうパソコンで変えた」ぶんより、「きょうスマホを開いた」ぶんの
     ほうが新しくなり、変えたはずの設定が逆に消される */
  function seedPrefs() {
    if (plainLook() || lookAt()) return Promise.resolve(null);
    remember("looksnap", JSON.stringify(readPrefs()));
    /* いちばん古い印。何も選んでいない端末には伝わるが、
       実際に設定を変えた端末には必ず負ける */
    remember("lookAt", "1");
    touched();
    return Promise.resolve(null);
  }

  /* すでに絵を入れてある端末に、いちばん古い印をつける。
     絵を入れていない端末（0）には必ず勝ち、
     実際にあとから入れ替えた端末には必ず負ける */
  function seedFace() {
    if (!SKIN.me || faceAt()) return;
    remember("faceAt", "1");
    touched();
  }

  function readPrefs() {
    var o = { id: "look", skins: [] };
    PREF_KEYS.forEach(function (k) { o[k] = recall(k) || ""; });
    SKIN_KEYS.forEach(function (k) { if (SKIN[k]) o.skins.push(skinName(k)); });
    return o;
  }

  /* 見た目を変えたことを控える。置き場（prefs）には入れず、
     記録そのものに相乗りさせる。写真やフォルダが確かに届いている
     通り道に乗せたほうが、届かない理由が減る。

     force を立てると、中身が同じでも時刻を押し直す。
     「この端末のを使う」と決めたときに、いちばん新しくするため */
  function savePrefs(force) {
    var now = JSON.stringify(readPrefs());
    if (!force && now === recall("looksnap")) return Promise.resolve(null);
    remember("looksnap", now);
    remember("lookAt", String(Date.now()));
    touched(true);
    return Promise.resolve(null);
  }

  function lookAt() { return Number(recall("lookAt") || 0); }

  /* アカウントの丸（アイコンの絵）だけは、見た目の他の設定とは
     別の時刻で持つ。配色を変えた端末が「いちばん新しい」になると、
     絵を入れた端末の絵がいつまでも渡らない——という取り残しが起きる。
     絵は「この端末の見た目」ではなく「このアカウントの顔」なので、
     一つずつ、最後に変えたものに寄せる */
  function faceAt() { return Number(recall("faceAt") || 0); }
  function faceNow() { return SKIN.me ? skinName("me") : ""; }

  /* 見た目の画像を、ドライブに置くときの名前。
     いつも同じ名前（skin_me）で置いていたせいで、2回目に絵を変えても
     「もう置いてある」と見なされ、新しい絵が送られなかった。
     受け取る側も「もう持っている」と見なして取りにいかなかった。
     入れ替えるたびに番号（いつ入れたか）を付けて、別の名前で置く。
     端末の中では、これまで通り skin_me の名前で持つ */
  function skinVer(k) { return recall("skinv_" + k) || ""; }
  function skinName(k) { var v = skinVer(k); return "skin_" + k + (v ? "~" + v : ""); }
  function isSkin(id) { return String(id).indexOf("skin_") === 0; }
  function skinLocal(id) { return String(id).split("~")[0]; }
  function skinVerOf(id) { var i = String(id).indexOf("~"); return i < 0 ? "" : String(id).slice(i + 1); }
  /* 見た目の勝ち負けで取り寄せる画像。丸の絵（me）は別勘定なので入れない。
     入れてしまうと、古い見た目に付いていた古い丸の絵で上書きされる */
  function lookSkinIds(pf) {
    return skinIds(pf).filter(function (id) { return skinLocal(id) !== "skin_me"; });
  }
  function faceStamp() { remember("faceAt", String(Date.now())); }

  /* 最後に送った見た目の指紋。
     送るかどうかを「時刻の大小」で決めていたのが間違いだった。
     前から選んである見た目や、前から入れてある絵には、
     いちばん古い印（1）しか付かない。記録の時刻（13桁）に必ず負けるので、
     「変わったものはありませんでした」で終わり、永久に送られなかった。
     大小ではなく「前に送ったものと違うか」で決める */
  function lookMark() {
    return JSON.stringify(readPrefs()) + "|" + lookAt() + "|" + faceNow() + "|" + faceAt()
      + "|" + (adFree() ? 1 : 0) + "|" + adAt();
  }
  /* 広告を消した・戻した時刻 */
  function adAt() { return Number(recall("adAt") || 0); }

  /* 届いた設定を、この端末に写す。画像は写真と同じ置き場から
     すでに降りてきているので、名札を頼りに読み直すだけでよい */
  function applyPrefs(look) {
    if (!look) return Promise.resolve(null);
    PREF_KEYS.forEach(function (k) { remember(k, look[k] || ""); });
    applyLook();
    return loadSkin().then(function () {
      /* 写したぶんを控えとして置き直す。置かないと、次に設定を
         見にいったときに「変わった」と見なして送り返してしまう */
      remember("looksnap", JSON.stringify(readPrefs()));
      paintAd();
    }, function () {});
  }

  /* 見た目に使う画像。写真と同じやり方で送り合う */
  function skinIds(pf) {
    return ((pf && pf.skins) || []).filter(Boolean);
  }

  function setView(v) {
    viewMode = v; remember("view", v);
    syncViewToggle(); paintStage();
  }
  function syncViewToggle() {
    var g = $("vGrid"), f = $("vFeed");
    if (g) g.setAttribute("aria-pressed", String(viewMode === "grid"));
    if (f) f.setAttribute("aria-pressed", String(viewMode === "feed"));
  }

  var exById = function (id) {
    for (var i = 0; i < exs.length; i++) if (exs[i].id === id) return exs[i];
    return null;
  };
  var itemById = function (id) {
    for (var i = 0; i < items.length; i++) if (items[i].id === id) return items[i];
    return null;
  };
  /* フォルダを跨いで引く。ボードはどのフォルダの写真も貼れるので、
     いま開いているフォルダの中だけを見ていては見つからない */
  var anyItem = function (id) {
    var it = itemById(id);
    if (it) return it;
    var all = browseAll || [];
    for (var i = 0; i < all.length; i++) if (all[i].id === id) return all[i];
    return null;
  };

  function dropUrls() {
    Object.keys(urlCache).forEach(function (k) {
      try { URL.revokeObjectURL(urlCache[k]); } catch (e) {}
    });
    urlCache = {};
  }
  function ensureUrls(ids) {
    var missing = ids.filter(function (i) { return i && !urlCache[i]; });
    if (!missing.length) return Promise.resolve();
    return Promise.all(missing.map(function (id) {
      return DB.get("blobs", id).then(function (r) {
        if (r && r.blob) urlCache[id] = URL.createObjectURL(r.blob);
      }).catch(function () {});
    }));
  }

  /* ============================================================
     起動
     ============================================================ */
  /* 思わぬところで止まったとき、黙って固まらないよう一言だけ知らせる。
     同じ知らせを続けて出さないよう、5秒あける。
     約束ごと（Promise）の取りこぼしは、通信の失敗などが多くて知らせるとうるさいので、記録だけ残す */
  var lastOops = 0;
  window.addEventListener("error", function (ev) {
    if (!ev || !ev.error) return;   /* 画像の読み込み失敗などは、ここでは扱わない */
    try { console.error(ev.error); } catch (x) {}
    if (Date.now() - lastOops < 5000) return;
    lastOops = Date.now();
    try { toast("うまくいかないところがありました。もう一度お試しください。", true); } catch (x) {}
  });
  window.addEventListener("unhandledrejection", function (ev) {
    try { console.warn("取りこぼし:", ev && ev.reason); } catch (x) {}
  });

  boot();

  /* 古い版では、写真1件ごとに「カテゴリ」が付いていた。
     カテゴリはフォルダの上位（棚）に移したので、
     写真に付いていた分類はタグに移し替える。消えるものは無い。 */
  /* browseAll は別に読み込んだ写しで、開いているフォルダの items とは
     別のもの。片方だけ書き換えると、棚の表紙が古いままになる */
  function syncBrowse(list) {
    if (!browseAll || !list || !list.length) return;
    var m = {};
    list.forEach(function (x) { if (x && x.id) m[x.id] = x; });
    browseAll.forEach(function (x, i) { if (m[x.id]) browseAll[i] = m[x.id]; });
  }

  /* browseAll は棚の表紙・点数・タグのもと。消したら落としておく */
  function forgetFromBrowse(id) {
    if (!browseAll) return;
    browseAll = browseAll.filter(function (x) { return x.id !== id; });
  }

  function migrateCats() {
    if (recall("catmoved") === "1") return Promise.resolve();
    return Promise.all([DB.all("brands"), DB.all("items")]).then(function (r) {
      var nameOf = {};
      (r[0] || []).forEach(function (b) { nameOf[b.id] = b.name; });
      var jobs = [];
      (r[1] || []).forEach(function (it) {
        if (!it.brandId) return;
        var nm = nameOf[it.brandId];
        it.brandId = null;
        if (nm) {
          it.tags = it.tags || [];
          if (it.tags.indexOf(nm) < 0) it.tags.push(nm);
        }
        jobs.push(DB.put("items", it));
      });
      return Promise.all(jobs);
    }).then(function () {
      remember("catmoved", "1");
    }).catch(function () {});
  }

  /* 前からある記録には時刻が無い。一度だけまとめて入れておく。
     作った時刻が分かるものはそれを使う。そのほうが、
     古いものが急に「今さっき変えた」顔をしないで済む */
  function stampOld() {
    if (recall("stamped") === "1") return Promise.resolve();
    var base = Date.now(), me = devId();
    return Promise.all(TRACKED.map(function (st) {
      return DB.all(st).then(function (rows) {
        var need = (rows || []).filter(function (r) { return !r.upAt; });
        if (!need.length) return null;
        need.forEach(function (r) {
          var t = Number(r.createdAt) || Date.parse(r.createdAt || r.date || "") || base;
          r.upAt = t;
          r.upBy = me;
        });
        return DB.putManyRaw(need.map(function (r) { return [st, r]; }));
      }, function () { return null; });
    })).then(function () {
      remember("stamped", "1");
    }).catch(function () {});
  }

  /* 消した記録は、置いたままだと増える一方で、
     同期のたびに送る分も重くなる。半年たったものは畳む。
     どの端末も同じ日数で畳むので、食い違いは長くは続かない。
     半年ぶりに開いた端末では消したものが戻ることがあるが、
     そこまで間が空いていれば、戻ってきたほうが気づける */
  var TOMB_KEEP = 180 * 24 * 60 * 60 * 1000;
  function trimGone() {
    var edge = Date.now() - TOMB_KEEP;
    return DB.all("gone").then(function (rows) {
      var old = (rows || []).filter(function (g) { return Number(g.upAt || 0) < edge; })
        .map(function (g) { return ["gone", g.id]; });
      return old.length ? DB.dropRaw(old, []) : null;
    }).catch(function () {});
  }

  /* テンプレートの置き場には、並び順の覚え書きも1件だけ混ざっている */
  function takeTemplates(rows) {
    var list = [], pref = null;
    (rows || []).forEach(function (t) {
      if (t && t.id === TPL_PREF) pref = t; else list.push(t);
    });
    userTpl = list.sort(function (a, b) { return (a.createdAt || 0) - (b.createdAt || 0); });
    tplOrder = (pref && pref.order) || [];
    tplHidden = (pref && pref.hidden) || [];
  }

  /* ============================================================
     鍵（アプリの玄関）
     ------------------------------------------------------------
     Face ID / Touch ID を使い、だめなら端末のパスコードで開く。
     アプリの画面だけを隠す鍵。写真は端末の中にあり、
     端末そのものを守っているのは iPhone のロック。
     鍵の入り切りは、ホーム（棚）の空いたところを長押しして行う。
     ============================================================ */
  /* いまは止めてある。アプリとして出したあとのアップデートで出す。
     true に戻せば、鍵の入り切り・開くときの確認がそのまま働く */
  var LOCK_NOW = false;
  var LOCK_AWAY = 5 * 60 * 1000;   /* 別の所へ5分以上いたら、戻ったとき鍵をかける */
  var lockAway = 0, lockMiss = 0;

  function lockOn() { return LOCK_NOW && recall("lock") === "1" && !!recall("lockId"); }
  function bytesOf(n) { var a = new Uint8Array(n); crypto.getRandomValues(a); return a; }
  function toB64(buf) {
    var b = new Uint8Array(buf), s = "";
    for (var i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
    return btoa(s);
  }
  function fromB64(str) {
    var bin = atob(str || ""), a = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
    return a;
  }

  /* 端末の鍵を作る。Face ID / Touch ID（だめなら端末のパスコード）で確かめてから作る */
  function lockEnroll() {
    return navigator.credentials.create({ publicKey: {
      challenge: bytesOf(32),
      rp: { name: "フォルポ" },
      user: { id: bytesOf(16), name: "folpo", displayName: "フォルポ" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
      authenticatorSelection: { authenticatorAttachment: "platform", userVerification: "required", residentKey: "discouraged" },
      timeout: 60000
    } }).then(function (c) {
      remember("lockId", toB64(c.rawId));
      remember("lock", "1");
    });
  }
  /* 鍵を確かめる。通ればよい（返事の中身は使わない。端末の中だけの鍵だから） */
  function lockCheck() {
    return navigator.credentials.get({ publicKey: {
      challenge: bytesOf(32),
      allowCredentials: [{ type: "public-key", id: fromB64(recall("lockId")) }],
      userVerification: "required",
      timeout: 60000
    } });
  }
  function lockCan() {
    if (!window.PublicKeyCredential || !navigator.credentials || !PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable) return Promise.resolve(false);
    return PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().catch(function () { return false; });
  }

  function lockOff() {
    remember("lock", ""); remember("lockId", "");
    hideLock();
  }

  function showLock(msg) {
    var el = $("lockScr");
    if (!el) {
      el = document.createElement("div");
      el.id = "lockScr"; el.className = "lockscr";
      document.body.appendChild(el);
    }
    el.innerHTML = '<div class="lockbox">'
      + '<div class="lockmark">FOLPO</div>'
      + '<p class="lockmsg" id="lkMsg">' + esc(msg || "鍵がかかっています") + "</p>"
      + '<button class="cta" id="lkGo">開く</button>'
      + '<div id="lkMore"></div>'
      + "</div>";
    el.style.display = "flex";
    $("lkGo").onclick = tryUnlock;
    if (lockMiss >= 2) lockMore();
  }
  function hideLock() {
    var el = $("lockScr");
    if (el) el.style.display = "none";
    lockMiss = 0;
  }

  function tryUnlock() {
    lockCheck().then(function () {
      hideLock();
    }, function () {
      lockMiss++;
      var m = $("lkMsg");
      if (m) m.textContent = "開けませんでした。もう一度押してください。";
      if (lockMiss >= 2) lockMore();
    });
  }

  /* 何度開けなくても、鍵をなくしたときの出口。
     Googleのログインでほんとうの持ち主だと確かめられれば、鍵を作り直して開く。
     Googleにつながっていない端末は、アプリを消して入れ直すしかない */
  function lockMore() {
    var box = $("lkMore");
    if (!box) return;
    box.innerHTML = '<button class="ghost" id="lkG" style="width:100%;margin-top:10px">Googleでログインして開く</button>'
      + '<p class="lockmsg" style="font-size:12px">Googleにつながっていなければ、アプリを消して入れ直すしかありません。端末の中のデータは消えます（送っていないものも）。</p>';
    $("lkG").onclick = function () {
      Shelf.link().then(function () {
        return lockEnroll();
      }).then(function () {
        hideLock();
        toast("鍵を作り直して、開きました");
      }).catch(function (e) { toast(why(e), true); });
    };
  }

  /* ホーム（棚）の空いたところを長く押すと、鍵の入り切りを出す */
  function lockSheet() {
    var on = lockOn();
    sheet('<div class="panel-head"><h3>鍵</h3>'
      + '<button class="iconbtn" id="lkX" aria-label="閉じる"><svg><use href="#i-x"/></svg></button></div>'
      + '<div class="panel-body"><div class="stack">'
      + '<button class="rowbtn" id="lkToggle"><div><b>' + (on ? "鍵をはずす" : "鍵をかける") + "</b></div>"
      + '<svg><use href="#i-' + (on ? 'out' : 'star') + '"/></svg></button>'
      + "</div></div>", "dialog");
    $("lkX").onclick = closeSheet;
    $("lkToggle").onclick = function () {
      if (on) {
        /* はずすときも、いま確かめる。ほかの人に外されないように */
        lockCheck().then(function () {
          lockOff();
          closeSheet();
          toast("鍵をはずしました");
        }, function () { toast("開けませんでした。鍵はかかったままです。", true); });
      } else {
        lockCan().then(function (ok) {
          if (!ok) { toast("この端末では、鍵を使えません。", true); return; }
          return lockEnroll().then(function () {
            closeSheet();
            toast("鍵をかけました");
          });
        }).catch(function (e) { toast("鍵をかけられませんでした。" + why(e), true); });
      }
    };
  }

  /* 鍵の仕掛け（起動のとき一度だけ） */
  function lockInit() {
    if (lockOn()) showLock();
    /* 別の所へ5分以上いたら、戻ったときに鍵をかける */
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) { lockAway = Date.now(); return; }
      if (lockOn() && lockAway && Date.now() - lockAway >= LOCK_AWAY) showLock();
      lockAway = 0;
    });
    /* ホームの空いたところを長押し */
    var lpTimer = null, lpAt = null;
    var SKIP = "button,a,input,textarea,select,label,[data-folder],[data-board],[data-open],[data-more],[data-t],[data-c],[data-tagall],[data-stag],[data-hit],.frame,.fsqwrap,.frowwrap,.tabbar,.dock,.sheet,.panel,.mini,.scrim,.lockscr";
    document.addEventListener("pointerdown", function (ev) {
      if (!LOCK_NOW || screen !== "shelf" || ev.button > 0 || lockUp()) return;
      if (ev.target.closest && ev.target.closest(SKIP)) return;
      lpAt = { x: ev.clientX, y: ev.clientY };
      clearTimeout(lpTimer);
      lpTimer = setTimeout(function () { lpTimer = null; lockSheet(); }, 700);
    }, true);
    document.addEventListener("pointermove", function (ev) {
      if (lpTimer && lpAt && Math.abs(ev.clientX - lpAt.x) + Math.abs(ev.clientY - lpAt.y) > 10) {
        clearTimeout(lpTimer); lpTimer = null;
      }
    }, true);
    ["pointerup", "pointercancel"].forEach(function (k) {
      document.addEventListener(k, function () { clearTimeout(lpTimer); lpTimer = null; }, true);
    });
  }
  function lockUp() { var el = $("lockScr"); return !!(el && el.style.display === "flex"); }

  function boot() {
    lockInit();
    applyLook();
    viewMode = recall("view") === "feed" ? "feed" : "grid";
    if (recall("shelfview") === "list") shelfView = "list";
    /* 並び順は SORTS を見て確かめる。ここに名前を書き並べると、
       並び順を足したときに直し忘れて復元されなくなる */
    var sv = recall("sort");
    if (SORTS.some(function (x) { return x.k === sv; })) sortMode = sv;
    syncViewToggle();
    wireDrop();
    paintShell();
    migrateCats().then(stampOld).then(trimGone).then(function () {
      return Promise.all([DB.all("exhibitions"), DB.all("templates"), DB.all("boards")]);
    }).then(function (r) {
      exs = r[0].sort(function (a, b) { return String(b.date || "").localeCompare(String(a.date || "")); });
      takeTemplates(r[1]);
      boards = r[2] || [];
      curEx = null;
      screen = "shelf";
      booted = true;
      /* 棚を描くのに全フォルダの中身の見出しが要る（表紙・点数・タグ） */
      return DB.all("items").then(function (all) { browseAll = all; }, function () { browseAll = []; });
    }).then(function () {
      paint();
      paintMe();
      loadSkin();
      /* ホーム画面のアイコンの長押しから「撮る」で開いたとき（manifest の shortcuts） */
      if (/[?&]cam=1(&|$)/.test(location.search)) {
        try { history.replaceState(null, "", location.pathname); } catch (e) {}
        camera();
      }
      paintTopBar();
      gauge();
      askPersist();
      tellVer();
      /* 同期は押したときだけ（v130）。ぶつかりが残っていれば上の帯に出す */
      countClash();
    }).catch(function (e) {
      booted = true;
      $("stage").innerHTML = '<div class="blank"><h2>データを開けませんでした</h2><p>' + esc(why(e)) + "</p></div>";
    });

    /* 窓を閉じる前に、送り残しがあるなら印だけでも残す */
    window.addEventListener("pagehide", function () {
      if (unsent) remember("unsent", "1");
    });

    if ("serviceWorker" in navigator) {
      /* 新しい版が実際に受け持ちを引き継いだ瞬間。ここが一番確かな合図 */
      var hadSW = !!navigator.serviceWorker.controller;
      navigator.serviceWorker.addEventListener("controllerchange", function () {
        if (hadSW) updateBar();
        hadSW = true;
      });
      window.addEventListener("load", function () {
        /* updateViaCache を切っておく。これが無いと、新しい版があるか
           調べるときに、ブラウザの手持ちの古い sw.js を見てしまう */
        navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).then(function (reg) {
          /* 新しい版が届いたら、黙って入れ替えず、こちらから声をかける。
             書きかけの画面が急に消えないように */
          reg.addEventListener("updatefound", function () {
            var w = reg.installing;
            if (!w) return;
            w.addEventListener("statechange", function () {
              if (w.state === "installed" && navigator.serviceWorker.controller) updateBar();
            });
          });
          /* すでに控えている版があれば、その場で声をかける */
          if (reg.waiting && navigator.serviceWorker.controller) updateBar();

          /* 新しい版がないか見にいく。開きっぱなしのときは1時間ごと。
             ただしホーム画面のアプリは、閉じずに戻ってくるかぎり
             load も時計も動かない。戻ってきたときに必ず見にいく */
          var lookedAt = 0;
          function look() {
            /* 立て続けには見にいかない。ただし間を空けすぎると、
               ちょっと離れて戻ってきたときに見のがす */
            if (Date.now() - lookedAt < 10000) return;
            lookedAt = Date.now();
            try { reg.update(); } catch (e) {}
          }
          look();
          setInterval(look, 60 * 60 * 1000);
          document.addEventListener("visibilitychange", function () {
            if (!document.hidden) look();
          });
        }).catch(function () {});
      });
    }

    /* 入れ替わったあとの知らせ。開き直したときに新しくなっていた、
       という場合はこちらが出る。帯を押す間もなく入れ替わることがあり、
       そのとき何も出ないと、更新されたのか分からない */
    function tellVer() {
      var seen = recall("appver");
      remember("appver", APPVER);
      if (!seen || seen === APPVER) return;
      var d = document.createElement("div");
      d.className = "upd on";
      d.id = "verbar";
      d.innerHTML = '<span>新しい版になりました（v' + esc(APPVER) + "）</span>"
        + '<button class="updx" id="verX" aria-label="閉じる">閉じる</button>';
      document.body.appendChild(d);
      var dock = document.querySelector(".dock");
      var h = dock ? Math.round(dock.getBoundingClientRect().height) : 92;
      d.style.bottom = (h + 12) + "px";
      $("verX").onclick = function () { d.remove(); };
      setTimeout(function () { if (d.parentNode) d.remove(); }, 12000);
    }

    /* 「新しい版があります」の帯。押したときだけ切り替える */
    function updateBar() {
      if ($("updbar")) return;
      var d = document.createElement("div");
      d.className = "upd on";
      d.id = "updbar";
      d.innerHTML = '<span>新しい版が届いています</span>'
        + '<button id="updGo">切り替える</button>'
        + '<button class="updx" id="updNo" aria-label="あとで">あとで</button>';
      document.body.appendChild(d);
      /* 下のバーと広告のぶんだけ持ち上げる。高さは端末や広告の有無で変わる */
      var dock = document.querySelector(".dock");
      var h = dock ? Math.round(dock.getBoundingClientRect().height) : 92;
      d.style.bottom = (h + 12) + "px";
      $("updGo").onclick = function () { location.reload(); };
      $("updNo").onclick = function () { d.remove(); };
    }
    window.addEventListener("beforeinstallprompt", function (e) {
      e.preventDefault(); deferredInstall = e;
    });
    window.addEventListener("appinstalled", function () {
      deferredInstall = null;
    });
  }

  function loadItems() {
    dropUrls();
    items = [];
    if (!curEx) return Promise.resolve();
    return DB.byEx(curEx).then(function (r) {
      items = r.sort(function (a, b) { return (a.createdAt || 0) - (b.createdAt || 0); });
    });
  }

  /* 端末に「このデータは勝手に消さないで」と伝える */
  function askPersist() {
    if (!navigator.storage || !navigator.storage.persist) return;
    navigator.storage.persisted().then(function (ok) {
      if (!ok) navigator.storage.persist().catch(function () {});
    }).catch(function () {});
  }

  function gauge() {
    var el = $("usage");
    if (!el) return;
    var total = items.reduce(function (a, b) { return a + (b.bytes || 0); }, 0);
    if (navigator.storage && navigator.storage.estimate) {
      navigator.storage.estimate().then(function (s) {
        if (s && s.usage != null) el.textContent = mb(s.usage) + " 使用中";
        else el.textContent = total ? mb(total) : "";
      }).catch(function () { el.textContent = total ? mb(total) : ""; });
    } else {
      el.textContent = total ? mb(total) : "";
    }
  }

  /* ============================================================
     表示
     ============================================================ */
  /* 「#暑い」と打っても「暑い」と打っても同じように拾う */
  function normQ(v) { return String(v || "").trim().replace(/^[#＃]+/, "").toLowerCase(); }

  function visible() {
    var q = normQ(query);
    var out = items.filter(function (it) {
      if (favOnly && !it.fav) return false;
      if (curTag === "none") { if ((it.tags || []).length) return false; }
      else if (curTag !== "all") { if ((it.tags || []).indexOf(curTag) < 0) return false; }
      if (!q) return true;
      var hay = (it.memo || "") + " " + (it.tags || []).join(" ") + " " + fieldText(it);
      return hay.toLowerCase().indexOf(q) >= 0;
    });
    return sortItems(out);
  }

  function paintShell() {
    $("stage").innerHTML = '<div class="nothing">読み込んでいます…</div>';
  }

  function paint() {
    paintSearchHint();
    paintEx();
    paintRail();
    paintAd();
    paintStage();
    placeQuick();
  }

  /* 同期の具合。上の帯の数字の並びの最後に出す（v128）。
     ログインしていないときは、オフラインのときだけ出す。
     オフラインでも撮ったものは端末に残る、と分かればよい */
  function paintSync() {
    var m = $("exMeta");
    if (!m) return;
    var el = $("syncBit");
    var off = navigator.onLine === false, t = "", k = "";
    if (typeof clashN !== "undefined" && clashN) { t = "ぶつかり " + clashN + "件"; k = "off"; }
    else if (off) { t = "オフライン"; k = "off"; }
    else if (typeof Shelf !== "undefined" && Shelf && Shelf.linked()) {
      if (typeof syncing !== "undefined" && syncing) { t = "同期中"; k = "run"; }
      else if (unsent) { t = "未送信あり"; k = "wait"; }
      else { t = "同期済み"; k = "ok"; }
    }
    if (!t) { if (el) el.remove(); return; }
    if (!el || el.parentNode !== m) {
      if (el) el.remove();
      el = document.createElement("span");
      el.id = "syncBit";
      m.appendChild(el);
    }
    el.className = "syncbit " + k;
    el.textContent = t;
  }
  window.addEventListener("online", paintSync);
  window.addEventListener("offline", paintSync);

  /* 下の帯の「撮る」（v132 でボタンを帯の中に移した）。1回押せばカメラが開く。
     起動したときに勝手にカメラは開かない。毎回すぐ撮るわけではないため。
     パソコンでは出さない（カメラで撮る道具ではないので） */
  function placeQuick() {
    var b = $("quickCam");
    if (b) b.hidden = onDesktop();
  }


  /* 広告を消してあるか。買い切りで消える */
  function adFree() { return recall("adfree") === "1"; }
  /* 見た目を自由にできる状態か（月額） */
  function isPro() { return recall("pro") === "1"; }

  /* 広告バナーの置き場。いまは中身の入っていない枠 */
  function paintAd() {
    var el = $("adSlot");
    if (!el) return;
    var show = !adFree();
    el.hidden = !show;
    el.innerHTML = show
      ? '<span>広告</span><button class="adx" id="adRemove">消す</button>'
      : "";
    document.documentElement.setAttribute("data-ad", show ? "on" : "off");
    var rm = $("adRemove");
    if (rm) rm.onclick = removeAdsDialog;
  }

  /* 背景の色を、並んだ見本から選ぶ */
  var CHART = [
    ["#FFFFFF", "#F7F7F5", "#EFEFEC", "#E4E4DF", "#D3D3CC", "#B8B8B0"],
    ["#FBF3E7", "#F6E7D2", "#F2D9BB", "#EFE3D0", "#E8DCC8", "#DCCBB0"],
    ["#FDECE6", "#FAD9CE", "#F6C3B2", "#F7E3DE", "#EED6CF", "#E2BCB0"],
    ["#EAF2EC", "#D6E8DB", "#BEDAC6", "#E3EEE6", "#CFE0D4", "#B2CBB9"],
    ["#E7F0F5", "#CFE3EE", "#B4D3E4", "#E0EDF2", "#CBDDE6", "#AAC6D6"],
    ["#ECEAF7", "#DAD6F0", "#C3BDE6", "#E9E7F3", "#D6D2E8", "#BDB6D8"],
    ["#F3F3F1", "#3E4348", "#2B2D33", "#1F2126", "#16171B", "#0C0D0F"]
  ];

  function colorDialog(slot) {
    var cur = recall(slot + "col") || "";
    var name = slot === "bg1" ? "上のエリア" : slot === "bg2" ? "中のエリア" : "メニューのエリア";

    $("minibox").innerHTML = "<h4>" + esc(name) + "の色</h4>"
      + "<p>押すとすぐ変わります。決まったら閉じてください。</p>"
      + '<div class="chart">' + CHART.map(function (row) {
          return row.map(function (c) {
            return '<button class="chip2" data-c="' + c + '" aria-pressed="'
              + (cur.toLowerCase() === c.toLowerCase()) + '" style="background:' + c + '" aria-label="' + c + '"></button>';
          }).join("");
        }).join("") + "</div>"
      + '<div class="field" style="margin-top:10px"><div class="label">自分で選ぶ</div>'
      + '<label class="freecol" style="background:' + esc(cur || "#F4F4F1") + '">'
      + "<span>" + esc(cur || "色を選ぶ") + "</span>"
      + '<input type="color" id="cdFree" value="' + esc(cur || "#F4F4F1") + '"></label></div>'
      + '<div class="minibtns"><button class="ghost" id="cdReset">戻す</button>'
      + '<button class="cta" id="cdOk">閉じる</button></div>';
    noAutofill($("minibox"));
    $("mini").className = "mini on";

    function put(v) {
      remember(slot + "col", v);
      savePrefs();
      DB.del("blobs", "skin_" + slot).catch(function () {}).then(function () {
        try { if (SKIN[slot]) URL.revokeObjectURL(SKIN[slot]); } catch (e) {}
        SKIN[slot] = "";
        applySkin();
      });
    }

    Array.prototype.forEach.call($("minibox").querySelectorAll("[data-c]"), function (b) {
      b.onclick = function () {
        Array.prototype.forEach.call($("minibox").querySelectorAll("[data-c]"), function (x) {
          x.setAttribute("aria-pressed", String(x === b));
        });
        put(b.getAttribute("data-c"));
      };
    });
    $("cdFree").oninput = function () {
      var lab = this.parentNode;
      lab.style.background = this.value;
      lab.querySelector("span").textContent = this.value;
      put(this.value);
    };
    $("cdReset").onclick = function () { remember(slot + "col", ""); savePrefs(); applySkin(); miniClose(); lookDialog(); };
    $("cdOk").onclick = function () { miniClose(); lookDialog(); };
  }

  /* 見た目を自由にする（月額）の案内。決済はまだ繋いでいない */
  function proDialog() {
    $("minibox").innerHTML = "<h4>自分の見た目にする</h4>"
      + "<p>上にバナーを差し込み、画面の3つのエリアに好きな色や画像を入れられます。"
      + "写真やメモの扱いは変わりません。</p>"
      + '<div class="pricebox"><b>月額</b><span>¥180</span></div>'
      + '<div class="hintline">まだ決済を繋いでいないので、いまは申し込めません。'
      + "配信先が決まってからになります。</div>"
      + '<div class="minibtns"><button class="ghost" id="prNo">閉じる</button>'
      + '<button class="cta" id="prYes" disabled>申し込む（準備中）</button></div>'
      + '<button class="ghost" id="prTry" style="width:100%;margin-top:8px">'
      + (isPro() ? "元に戻す（確認用）" : "試しに使ってみる（確認用）") + "</button>";
    noAutofill($("minibox"));
    $("mini").className = "mini on";
    $("prNo").onclick = miniClose;
    $("prTry").onclick = function () {
      remember("pro", isPro() ? "0" : "1");
      savePrefs();
      miniClose();
      toast(isPro() ? "使えるようにしました（確認用）" : "元に戻しました");
      if (isPro()) lookDialog();
    };
  }

  /* 広告を消す（買い切り）の案内。決済はまだ繋いでいない */
  function removeAdsDialog() {
    $("minibox").innerHTML = "<h4>広告を消す</h4>"
      + "<p>一度払えば、この端末から広告が消えます。毎月の支払いはありません。"
      + "見た目の設定やバナーは、払わなくても最初から全部使えます。</p>"
      + '<div class="pricebox"><b>買い切り</b><span>¥480</span></div>'
      + '<div class="hintline">まだ決済を繋いでいないので、いまは買えません。'
      + "配信先が決まったら、ここから購入できるようにします。</div>"
      + '<div class="minibtns"><button class="ghost" id="adNo">閉じる</button>'
      + '<button class="cta" id="adYes" disabled>購入する（準備中）</button></div>'
      + '<button class="ghost" id="adTry" style="width:100%;margin-top:8px">'
      + (adFree() ? "広告を戻す（確認用）" : "試しに消してみる（確認用）") + "</button>";
    noAutofill($("minibox"));
    $("mini").className = "mini on";
    $("adNo").onclick = miniClose;
    $("adTry").onclick = function () {
      remember("adfree", adFree() ? "0" : "1");
      remember("adAt", String(Date.now()));
      savePrefs(true);
      miniClose(); paintAd();
      toast(adFree() ? "広告を消しました（確認用）" : "広告を戻しました");
    };
  }

  /* 上のバナーと、3つのエリアの背景。画像は端末の中に持つ */
  /* ファイルを選ぶ窓を開いた時刻。開けている間は、
     Googleの窓を開ける動き（合鍵の取り直し）を止める */
  var fileAt = 0;
  function fileWait() { fileAt = Date.now(); }

  var SKIN = { banner: "", bg1: "", bg2: "", bg3: "", me: "" };
  var SKIN_KEYS = ["banner", "bg1", "bg2", "bg3", "me"];

  function loadSkin() {
    return Promise.all(SKIN_KEYS.map(function (k) {
      return DB.get("blobs", "skin_" + k).then(function (r) {
        if (r && r.blob) {
          try { if (SKIN[k]) URL.revokeObjectURL(SKIN[k]); } catch (e) {}
          SKIN[k] = URL.createObjectURL(r.blob);
          /* 番号の付け方を入れる前（v103より前）の絵には番号が無い。
             番号が無いと、受け取る側は「もう持っている」と見なして古い絵のままになる。
             中身から番号を作るので、同じ絵なら、どの端末でも同じ番号になる */
          if (!skinVer(k)) {
            return blobTag(r.blob).then(function (v) { if (v && !skinVer(k)) remember("skinv_" + k, v); });
          }
        }
      }, function () {});
    })).then(applySkin, function () {});
  }
  /* 中身の指紋。短い16進。作れなければ空 */
  function blobTag(blob) {
    try {
      if (!(window.crypto && crypto.subtle && blob.arrayBuffer)) return Promise.resolve("");
      return blob.arrayBuffer().then(function (ab) { return crypto.subtle.digest("SHA-1", ab); })
        .then(function (h) {
          return Array.prototype.map.call(new Uint8Array(h).slice(0, 6), function (x) {
            return ("0" + x.toString(16)).slice(-2);
          }).join("");
        }, function () { return ""; });
    } catch (e) { return Promise.resolve(""); }
  }

  function areaEl(k) {
    if (k === "bg1") return document.querySelector("header.top");
    if (k === "bg2") return document.body;
    if (k === "bg3") return $("tabbar");
    return null;
  }

  function applySkin() {
    paintBanner();
    paintMe();
    ["bg1", "bg2", "bg3"].forEach(function (k) {
      var el = areaEl(k);
      if (!el) return;
      var col = recall(k + "col");
      if (SKIN[k]) el.style.background = "url(" + SKIN[k] + ") center/cover no-repeat";
      else if (col) el.style.background = col;
      else el.style.background = "";
    });
  }

  /* アカウントの丸。ログインしていれば頭文字、していなければ人の形。
     Googleとのやりとりは、ここを押せば全部ある */
  /* アカウントの頭文字。絵を選んでいないときは、これが丸に出る */
  function meLetter() {
    var head = (Shelf.who() || "?").trim().charAt(0).toUpperCase();
    return /[A-Za-z0-9]/.test(head) ? head : "●";
  }

  /* 同期しているあいだ、下の丸にも輪をまわす。
     アカウント画面を閉じていても、働いていることが分かるように */
  function busyMark() {
    var e = $("meBtn");
    if (!e) return;
    /* 裏で静かに走っているぶんは、見せない。
       触ってもいないのに輪が回り続けると、落ち着かない。
       押したときだけ回す（押すと quietSync が下りる） */
    if (typeof syncing !== "undefined" && syncing && !quietSync) e.classList.add("working");
    else e.classList.remove("working");
    paintSync();
  }

  function paintMe() {
    var el = $("meBtn");
    if (!el) return;
    var who = Shelf.linked() ? Shelf.who() : "";
    el.style.backgroundImage = SKIN.me ? 'url("' + SKIN.me + '")' : "";
    if (SKIN.me) {
      el.className = "metab pic" + (Shelf.linked() ? " on" : "");
      el.textContent = "";
    } else if (Shelf.linked()) {
      el.className = "metab on";
      el.textContent = meLetter();
    } else {
      el.className = "metab";
      el.innerHTML = '<svg><use href="#i-me"/></svg>';
    }
    /* 描き直しても、回っている印が消えないように */
    busyMark();
    el.setAttribute("aria-label", Shelf.linked()
      ? ("アカウント（" + (who || "ログイン中") + "）") : "Googleでログイン");
    el.onclick = teamSheet;
  }

  function paintBanner() {
    var el = $("banner");
    if (!el) return;
    var col = recall("bannercol") || "";
    if (SKIN.banner) {
      el.className = "banner has";
      el.style.background = "";
      el.innerHTML = '<img src="' + SKIN.banner + '" alt="">';
    } else {
      el.className = "banner";
      el.style.background = col || "";
      /* 右上の銘だけは欧文の大文字。画面のほかの場所は「フォルポ」で通す。
         ここは字面を見せる印なので、カタカナより欧文のほうが締まる */
      el.innerHTML = '<span class="bmark">FOLPO</span>';
    }
  }

  /* 画像を選んで、その場所に入れる */
  var skinSlot = "";
  function pickSkin(slot) {
    skinSlot = slot;
    fileWait();
    $("skinIn").click();
  }
  /* 場所ごとの仕上がりの寸法。この比で切り取る。
     round は、丸く出るところ。切り取る画面に丸の目安を出す */
  var SKIN_SIZE = {
    banner: { w: 1200, h: 400 },   /* 横長の帯 */
    bg1:    { w: 1200, h: 800 },   /* 見出しのうしろ */
    bg2:    { w: 900,  h: 1600 },  /* 画面ぜんたい。縦長 */
    bg3:    { w: 1400, h: 320 },   /* 下のバー */
    me:     { w: 480,  h: 480, round: true }   /* アカウントの丸 */
  };

  function saveSkin(file) {
    if (!file || !skinSlot) return;
    cropSheet(file, skinSlot);
  }

  /* 入れる前に、位置と大きさを決める画面。
     指でずらす、2本指かつまみで拡大。決めたらその見えたままを切り取って持つ */
  function cropSheet(file, slot) {
    var spec = SKIN_SIZE[slot] || SKIN_SIZE.bg2;
    var url = URL.createObjectURL(file);

    sheet('<div class="panel-head"><h3>位置と大きさ</h3>'
      + '<div style="display:flex;gap:8px">'
      + '<button class="iconbtn" id="cpNo" aria-label="やめる"><svg><use href="#i-back"/></svg></button>'
      + '<button class="iconbtn ok" id="cpOk" aria-label="これで入れる"><svg><use href="#i-check"/></svg></button>'
      + "</div></div>"
      + '<div class="panel-body">'
      + '<div class="cropbox' + (spec.round ? " round" : "")
      + '" id="cpBox" style="aspect-ratio:' + spec.w + "/" + spec.h + '">'
      + '<img id="cpImg" src="' + url + '" alt="" draggable="false">'
      + "</div>"
      + '<div class="field"><div class="label">大きさ</div>'
      + '<input class="zoom" id="cpZoom" type="range" min="25" max="320" value="100" step="1">'
      + '<div class="hintline">画像を指でずらすと位置が変わります。2本指でつまんでも大きさを変えられます。'
      + (spec.round
          ? "丸の中に入るぶんが、そのまま出ます。"
          : "ここに見えているとおりに切り取って持ちます。")
      + "小さくすると引いた絵になり、余ったところは白になります。</div></div>"
      + '<div class="panel-foot"><button class="ghost" id="cpAll">全体を入れる</button>'
      + '<button class="ghost" id="cpFit">はじめに戻す</button></div>'
      + "</div>", "dialog");

    var box = $("cpBox"), img = $("cpImg"), zoom = $("cpZoom");
    var st = { s: 1, x: 0, y: 0 };      /* 拡大率と、中心からのずれ（px） */
    var nat = { w: 0, h: 0 };
    var ZMIN = 0.25, ZMAX = 3.2;

    /* 枠いっぱいに広げたときの大きさを1として、そこからの拡大率で置く。
       大事なのは、写真の縦横の比をここで崩さないこと。
       以前は枠の形のまま伸び縮みさせていたので、丸や帯に入れると
       顔が縦に潰れていた */
    function fit() {
      var bw = box.clientWidth, bh = box.clientHeight;
      if (!nat.w || !nat.h) return { w: bw, h: bh };
      var k = Math.max(bw / nat.w, bh / nat.h) * st.s;
      return { w: nat.w * k, h: nat.h * k };
    }
    /* 写真まるごとが枠に収まる拡大率。これより小さくすると、
       四方に白が出る */
    function whole() {
      var bw = box.clientWidth, bh = box.clientHeight;
      if (!nat.w || !nat.h) return 1;
      return Math.min(bw / nat.w, bh / nat.h) / Math.max(bw / nat.w, bh / nat.h);
    }
    function draw() {
      var d = fit();
      img.style.width = d.w + "px";
      img.style.height = d.h + "px";
      img.style.transform = "translate(-50%, -50%) translate(" + st.x + "px, " + st.y + "px)";
    }
    function clamp() {
      var bw = box.clientWidth, bh = box.clientHeight, d = fit();
      /* はみ出しているときは枠を埋めたまま、
         小さくしているときは枠から出ないところまで動かせる */
      var mx = Math.abs(d.w - bw) / 2, my = Math.abs(d.h - bh) / 2;
      st.x = Math.max(-mx, Math.min(mx, st.x));
      st.y = Math.max(-my, Math.min(my, st.y));
    }
    function setZ(v) {
      st.s = Math.max(ZMIN, Math.min(ZMAX, v));
      zoom.value = Math.round(st.s * 100);
      clamp(); draw();
    }
    img.onload = function () {
      nat.w = img.naturalWidth; nat.h = img.naturalHeight;
      st = { s: 1, x: 0, y: 0 };
      /* 下限は「まるごと収まる」より、さらにひと回り小さいところまで。
         正方形の写真を丸に入れるときは whole() が 1 になるので、
         そこで止めてしまうと、ひと回り小さく置くことができない */
      zoom.min = String(Math.max(10, Math.round(whole() * 55)));
      ZMIN = parseInt(zoom.min, 10) / 100;
      setZ(1);
    };

    zoom.oninput = function () { setZ(parseInt(this.value, 10) / 100); };
    $("cpFit").onclick = function () { st.x = 0; st.y = 0; setZ(1); };
    $("cpAll").onclick = function () { st.x = 0; st.y = 0; setZ(whole()); };

    /* 指で動かす。2本なら、つまんだ幅で大きさも変える */
    var pts = {}, base = null;
    box.addEventListener("pointerdown", function (e) {
      box.setPointerCapture(e.pointerId);
      pts[e.pointerId] = { x: e.clientX, y: e.clientY };
      base = null;
    });
    box.addEventListener("pointermove", function (e) {
      if (!pts[e.pointerId]) return;
      var ids = Object.keys(pts);
      if (ids.length === 1) {
        st.x += e.clientX - pts[e.pointerId].x;
        st.y += e.clientY - pts[e.pointerId].y;
        pts[e.pointerId] = { x: e.clientX, y: e.clientY };
        clamp(); draw();
      } else if (ids.length >= 2) {
        pts[e.pointerId] = { x: e.clientX, y: e.clientY };
        var a = pts[ids[0]], b = pts[ids[1]];
        var d = Math.hypot(a.x - b.x, a.y - b.y);
        if (base == null) { base = { d: d, s: st.s }; return; }
        setZ(base.s * (d / base.d));
      }
    });
    ["pointerup", "pointercancel"].forEach(function (k) {
      box.addEventListener(k, function (e) { delete pts[e.pointerId]; base = null; });
    });

    $("cpNo").onclick = function () {
      try { URL.revokeObjectURL(url); } catch (e) {}
      closeSheet(); lookDialog();
    };
    $("cpOk").onclick = function () {
      var bw = box.clientWidth, bh = box.clientHeight;
      var d = fit();                          /* 画面上での見た目の大きさ */
      var k = spec.w / bw;                    /* 画面 → 仕上がりの倍率 */
      var c = document.createElement("canvas");
      c.width = spec.w; c.height = spec.h;
      var g = c.getContext("2d");
      g.imageSmoothingQuality = "high";
      /* 引いて使うぶん、写真の外側は白にしておく。
         何も敷かないと、そこが黒く出る */
      g.fillStyle = "#FFFFFF";
      g.fillRect(0, 0, spec.w, spec.h);
      g.drawImage(img,
        (bw / 2 + st.x - d.w / 2) * k,
        (bh / 2 + st.y - d.h / 2) * k,
        d.w * k, d.h * k);
      c.toBlob(function (blob) {
        try { URL.revokeObjectURL(url); } catch (e) {}
        if (!blob) { toast("画像を作れませんでした。", true); return; }
        putSkin(slot, blob);
      }, "image/jpeg", 0.85);
    };
  }

  function putSkin(slot, blob) {
    progress(20);
    DB.put("blobs", { id: "skin_" + slot, blob: blob }).then(function () {
      return DB.get("blobs", "skin_" + slot);
    }).then(function (r) {
      try { if (SKIN[slot]) URL.revokeObjectURL(SKIN[slot]); } catch (e) {}
      SKIN[slot] = r && r.blob ? URL.createObjectURL(r.blob) : "";
      remember(slot + "col", "");
      /* 新しい絵には新しい番号。これでドライブに別の名前で置かれる */
      remember("skinv_" + slot, String(Date.now()));
      progress(100);
      applySkin();
      if (slot === "me") faceStamp();
      savePrefs();
      closeSheet();
      toast("入れました");
      if (slot === "me") teamSheet(); else lookDialog();
    }).catch(function (e) { progress(100); toast(why(e), true); });
  }
  function clearSkin(slot) {
    DB.del("blobs", "skin_" + slot).catch(function () {}).then(function () {
      try { if (SKIN[slot]) URL.revokeObjectURL(SKIN[slot]); } catch (e) {}
      SKIN[slot] = "";
      remember(slot + "col", "");
      remember("skinv_" + slot, "");
      applySkin();
      if (slot === "me") faceStamp();
      savePrefs();
      if (slot === "me") teamSheet(); else lookDialog();
    });
  }

  function paintSearchHint() {
    var q = $("q");
    if (!q) return;
    q.placeholder = screen === "shelf" ? "メモ・タグ・名前で探す" : "このフォルダの中を探す";
    var al = $("addLabel"), ab = $("btnAdd");
    if (al) al.textContent = screen === "shelf" ? "新しくつくる" : "追加";
    if (ab) ab.setAttribute("aria-label", screen === "shelf" ? "新しくつくる" : "写真や録音を追加する");
    var st = $("btnSort"), vt = document.querySelector(".viewtoggle");
    if (st) st.textContent = sortLabel();
    if (vt) vt.hidden = false;
    var g = $("vGrid"), f = $("vFeed");
    if (g && f) {
      var fu = f.querySelector("use");
      if (screen === "shelf") {
        g.title = "正方形で並べる"; g.setAttribute("aria-label", "正方形で並べる");
        f.title = "行で並べる";     f.setAttribute("aria-label", "行で並べる");
        if (fu) fu.setAttribute("href", "#i-list");
        g.setAttribute("aria-pressed", String(shelfView === "sq"));
        f.setAttribute("aria-pressed", String(shelfView === "list"));
      } else {
        g.title = "一覧"; g.setAttribute("aria-label", "一覧で見る");
        f.title = "大きく"; f.setAttribute("aria-label", "1件ずつ大きく見る");
        if (fu) fu.setAttribute("href", "#i-feed");
        syncViewToggle();
      }
    }
  }

  function paintEx() {
    var t = $("exTitle"), cb = $("exCat"), pick = $("exPick");
    var bits = [];

    if (screen === "shelf") {
      document.documentElement.setAttribute("data-screen", "shelf");
      pick.className = "exbtn still";
      pick.setAttribute("aria-label", "フォルポ");
      t.textContent = "";
      if (cb) cb.innerHTML = "";
      if (exs.length) {
        bits.push(exs.length + " フォルダ");
        bits.push(((browseAll || []).length) + " 点");
      }
      $("exMeta").innerHTML = bits.map(function (b) { return "<span>" + b + "</span>"; }).join(""); paintSync();
      return;
    }
    if (screen === "board") {
      document.documentElement.setAttribute("data-screen", "board");
      var bd = boardById(curBoard);
      pick.className = "exbtn back";
      pick.setAttribute("aria-label", "棚にもどる");
      t.textContent = (bd && bd.name) || "";
      if (cb) {
        cb.innerHTML = '<button class="catcrumb" id="bdSet">'
          + '<svg><use href="#i-grid"/></svg>'
          + "<span>" + esc(bd ? paperName(bd) : "") + "</span></button>";
        var bs = $("bdSet");
        if (bs) bs.onclick = function () { if (bd) boardDialog(bd); };
      }
      $("exMeta").innerHTML = bd
        ? "<span>" + pagesOf(bd).length + " ページ</span><span>" + boardCount(bd) + " 枚</span>"
          + (boardWords(bd) ? "<span>文字 " + boardWords(bd) + "</span>" : "")
        : "";
      paintSync();
      return;
    }
    document.documentElement.setAttribute("data-screen", "folder");

    var ex = exById(curEx);
    pick.className = "exbtn back";
    pick.setAttribute("aria-label", "棚にもどる");
    t.textContent = (ex && ex.name) || "";
    if (cb) {
      var c = catOf(ex);
      cb.innerHTML = '<button class="catcrumb" id="catPick">'
        + '<svg><use href="#i-book"/></svg>'
        + "<span>" + (c ? esc(c) : "カテゴリなし") + "</span></button>";
      var cp = $("catPick");
      if (cp) cp.onclick = function () { if (ex) askCat(ex); };
    }
    if (ex) {
      if (ex.date) bits.push(esc(ex.date));
      if (ex.venue) bits.push(esc(ex.venue));
      bits.push(items.length + " 点");
      var favN = 0;
      items.forEach(function (i) { if (i.fav) favN++; });
      if (favN) bits.push("★ " + favN);
    }
    $("exMeta").innerHTML = bits.map(function (b) { return "<span>" + b + "</span>"; }).join(""); paintSync();
  }

  /* カテゴリの並び順。利用者が入れ替えたぶんを覚えておく。
     覚えていない名前は、あいうえお順であとに続ける */
  function catOrder() {
    try { return JSON.parse(recall("catorder") || "[]") || []; } catch (e) { return []; }
  }
  function sortCats(list) {
    var ord = catOrder();
    return list.slice().sort(function (a, b) {
      var x = ord.indexOf(a), y = ord.indexOf(b);
      if (x < 0 && y < 0) return a.localeCompare(b, "ja");
      if (x < 0) return 1;
      if (y < 0) return -1;
      return x - y;
    });
  }
  function railOpen() { return recall("railshut") !== "1"; }

  /* 棚のタブ＝カテゴリ。フォルダの中のタブ＝タグ */
  function paintRail() {
    var rail = $("rail");

    if (screen === "board") { rail.innerHTML = ""; return; }
    if (screen === "shelf") {
      if (!exs.length) { rail.innerHTML = ""; return; }
      var cc = {}, noCat = 0;
      exs.forEach(function (e) {
        var c = (e.cat || "").trim();
        if (c) cc[c] = (cc[c] || 0) + 1; else noCat++;
      });
      var cks = sortCats(Object.keys(cc));

      /* たたんであるときは、いま選んでいるものだけを出す。
         カテゴリが増えると帯だけで画面がうるさくなるため */
      if (!railOpen()) {
        var nm = curCat === "all" ? "すべて" : (curCat === "none" ? "カテゴリなし" : curCat);
        var cn = curCat === "all" ? exs.length : (curCat === "none" ? noCat : (cc[curCat] || 0));
        rail.innerHTML = '<button class="tag railtog" id="railMore" aria-pressed="true">'
          + esc(nm) + '<span class="n">' + cn + '</span><span class="chev"></span></button>';
        $("railMore").onclick = function () { remember("railshut", ""); paintRail(); };
        return;
      }

      var h = '<button class="tag" data-c="all" aria-pressed="' + (curCat === "all") + '">すべて<span class="n">' + exs.length + "</span></button>"
        /* たたむ印は「すべて」のすぐ右。並びのいちばん後ろに置いていたときは、
           カテゴリが増えるほど遠のいて、横に送らないと押せなかった。
           帯の頭はいつも同じ場所にあるので、ここなら迷わない */
        + '<button class="tag railtog shut" id="railLess" aria-label="カテゴリをたたむ"><span class="chev up"></span></button>';
      cks.forEach(function (c) {
        h += '<button class="tag" data-c="' + esc(c) + '" aria-pressed="' + (curCat === c) + '" data-cat="' + esc(c) + '">' + esc(c) + '<span class="n">' + cc[c] + "</span></button>";
      });
      if (noCat && cks.length) h += '<button class="tag" data-c="none" aria-pressed="' + (curCat === "none") + '">カテゴリなし<span class="n">' + noCat + "</span></button>";
      rail.innerHTML = h;
      $("railLess").onclick = function () { remember("railshut", "1"); paintRail(); };
      wireCatHold(rail);
      return;
    }

    /* タグの一覧は上に出さない。上がうるさくなるため。
       絞り込んでいるときだけ、いま何で絞っているかを出す */
    if (!curEx || curTag === "all") { rail.innerHTML = ""; return; }
    var label = curTag === "none" ? "タグなし" : "#" + curTag;
    rail.innerHTML = '<button class="tag" data-t="all" aria-pressed="true">'
      + esc(label) + '<span class="n">' + visible().length + "</span>"
      + '<span class="clearx">×</span></button>';
  }

  /* カテゴリの札を長押しして、横に並べ替える。
     タイルの並べ替えと同じ考え方で、こちらは横一列ぶん */
  function wireCatHold(rail) {
    if (rail._cathold) return;
    rail._cathold = true;
    var timer = null, held = false, node = null, sx = 0, dragging = false;
    var eat = false, eatTimer = null;

    function lift(n) {
      n.classList.add("lifted");
      if (navigator.vibrate) { try { navigator.vibrate(12); } catch (x) {} }
    }
    function drop() {
      Array.prototype.forEach.call(rail.querySelectorAll(".lifted"), function (n) { n.classList.remove("lifted"); });
    }
    function eatClick() {
      eat = true;
      clearTimeout(eatTimer);
      eatTimer = setTimeout(function () { eat = false; }, 400);
    }
    function save() {
      var out = [];
      Array.prototype.forEach.call(rail.querySelectorAll("[data-cat]"), function (n) {
        out.push(n.getAttribute("data-cat"));
      });
      try { remember("catorder", JSON.stringify(out)); } catch (e) {}
      toast("この並びで覚えました");
    }

    rail.addEventListener("dragstart", function (e) { e.preventDefault(); });
    rail.addEventListener("touchmove", function (e) { if (held) e.preventDefault(); }, { passive: false });

    var byMouse = false;
    rail.addEventListener("pointerdown", function (e) {
      var n = e.target.closest("[data-cat]");
      if (!n) return;
      node = n; sx = e.clientX; held = false; dragging = false;
      byMouse = mouseLike(e);
      clearTimeout(timer);
      timer = setTimeout(function () { held = true; lift(n); }, 450);
    });

    rail.addEventListener("pointermove", function (e) {
      if (!node) return;
      if (!held) {
        if (Math.abs(e.clientX - sx) <= 9) return;
        clearTimeout(timer);
        /* マウスなら、待たずにそのまま並べ替えへ */
        if (!byMouse) return;
        held = true; lift(node);
      }
      if (!dragging) {
        dragging = true;
        try { rail.setPointerCapture(e.pointerId); } catch (x) {}
        rail.classList.add("reordering");
      }
      e.preventDefault();
      /* 指が入っている札の、左半分なら手前、右半分なら後ろへ差し込む */
      var over = null;
      Array.prototype.forEach.call(rail.querySelectorAll("[data-cat]"), function (t) {
        if (t === node) return;
        var b2 = t.getBoundingClientRect();
        if (e.clientX >= b2.left && e.clientX <= b2.right) over = t;
      });
      if (!over) return;
      var b3 = over.getBoundingClientRect();
      rail.insertBefore(node, e.clientX > b3.left + b3.width / 2 ? over.nextSibling : over);
    });

    ["pointerup", "pointercancel", "pointerleave"].forEach(function (k) {
      rail.addEventListener(k, function () {
        clearTimeout(timer);
        var wasDrag = dragging, wasHeld = held;
        held = false; dragging = false; node = null;
        rail.classList.remove("reordering");
        drop();
        if (wasDrag) { eatClick(); save(); return; }
        if (wasHeld) eatClick();
      });
    });

    rail.addEventListener("click", function (e) {
      if (!eat) return;
      eat = false;
      clearTimeout(eatTimer);
      e.preventDefault(); e.stopPropagation();
    }, true);
  }

  /* 案内の文で、メニューの場所をどう言うか。
     広い画面ではメニューが下の帯から左の袖へ移るので、
     「下の右端にある丸」のままでは、どこを指しているのか分からなくなる */
  function wideDock() {
    try { return window.matchMedia("(min-width:1000px)").matches; } catch (e) { return false; }
  }
  function meWhere() { return wideDock() ? "左のメニューの下にある丸" : "下の右端にある丸"; }

  /* 窓のいちばん上、閉じる・最小化がある帯の色。
     パソコンの窓では、その下が左の袖（白い帯）と地続きに見えるので、
     帯も白にそろえる。電話では画面ぜんたいが配色の色なので、そのまま */
  var BAR_LITE = "#A9DDC8";
  function paintTopBar() {
    var m = document.querySelector('meta[name="theme-color"][media*="light"]');
    if (!m) return;
    m.setAttribute("content", wideDock() ? "#FFFFFF" : BAR_LITE);
  }

  /* マウスやトラックパッドで触っているか。
     指のときは、押したまま動かす＝画面を送る、なので、
     並べ替えに入る前に「長押し」で意思を確かめる必要がある。
     マウスには送る動きが無い（送るのはホイール）ので、待つ理由がない。
     押して動かした時点で並べ替えに入れてよい */
  function mouseLike(ev) {
    var t = ev && ev.pointerType;
    return t === "mouse" || t === "pen" || t === undefined;
  }
  function plusWhere() { return wideDock() ? "左のメニューの" : "下の"; }

  function standalone() {
    return window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
  }
  function isIOS() {
    return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  }

  /* 試用のための枠の中では、ホーム画面に入れられない */
  function inFrame() {
    try { return window.self !== window.top; } catch (e) { return true; }
  }

  /* 案内は画面に出しっぱなしにせず、メニューの中に置く */
  function installRow() {
    if (standalone() || inFrame()) return "";
    var how = deferredInstall
      ? "アプリとして開けるようになります。電波がなくても動きます"
      : isIOS()
        ? "共有ボタン →「ホーム画面に追加」を選んでください"
        : "ブラウザのメニュー →「アプリをインストール」を選んでください";
    return '<button class="rowbtn" id="sInstall"><div><b>ホーム画面に追加する</b>'
      + "<span>" + esc(how) + '</span></div><svg><use href="#i-plus"/></svg></button>';
  }

  /* フォルダの長押し。持ち上がってから指を動かせば並べ替え、
     動かさずに離せば選択肢。写真のタイルと同じ手ざわりにしてある */
  function wireFolderHold(box) {
    if (!box || box._hold) return;
    box._hold = true;
    var timer = null, id = "", x0 = 0, y0 = 0, held = false, node = null, drag = null;
    var eat = false, eatTimer = null;

    function stop() { if (timer) { clearTimeout(timer); timer = null; } }
    /* 長押しや並べ替えのあとに続くタップを、1回だけ飲み込む */
    function eatClick() {
      eat = true;
      clearTimeout(eatTimer);
      eatTimer = setTimeout(function () { eat = false; }, 400);
    }
    function lift(n) {
      n.classList.add("lifted");
      if (navigator.vibrate) { try { navigator.vibrate(12); } catch (e) {} }
    }
    function drop() { if (node) node.classList.remove("lifted"); }
    /* 並べ替えの入れもの。正方形のときは格子、行のときは縦一列。
       さがした結果や、ボードの並びは動かさない */
    function place(n) {
      var p = n && n.parentNode;
      if (!p) return null;
      if (p.classList.contains("sqgrid")) return { vert: false };
      if (p.classList.contains("frows")) return { vert: true };
      return null;
    }

    /* つまんだとき、ブラウザが「画像を持ち出す」動作を始めて
       指の追跡が打ち切られるのを止める */
    box.addEventListener("dragstart", function (ev) { ev.preventDefault(); });
    /* 持ち上がっているあいだは、指で動かしても画面をスクロールさせない */
    box.addEventListener("touchmove", function (ev) {
      if (held) ev.preventDefault();
    }, { passive: false });

    var byMouse = false;
    box.addEventListener("pointerdown", function (ev) {
      var f = ev.target.closest("[data-folder]");
      if (!f) return;
      id = f.getAttribute("data-folder");
      node = f.closest(".fsqwrap, .frowwrap") || f;
      x0 = ev.clientX; y0 = ev.clientY; held = false; drag = null;
      byMouse = mouseLike(ev);
      stop();
      timer = setTimeout(function () {
        timer = null; held = true; lift(node);
      }, 480);
    });

    box.addEventListener("pointermove", function (ev) {
      var far = Math.abs(ev.clientX - x0) > 9 || Math.abs(ev.clientY - y0) > 9;
      if (!held) {
        if (!far) return;
        stop();
        /* マウスなら、待たずにそのまま並べ替えへ */
        if (!byMouse || !node || !place(node)) return;
        held = true; lift(node);
      }
      if (!drag && far && node) {
        var pl = place(node);
        if (!pl) return;
        try { box.setPointerCapture(ev.pointerId); } catch (e) {}
        drag = beginReorder(node, { save: saveFolderOrder, vert: pl.vert, keep: true });
      }
      if (drag) { ev.preventDefault(); drag.move(ev.clientX, ev.clientY); }
    });

    /* onBox は、フォルダの上で離したときだけ true。
       窓ぜんたいで拾ったぶんは後始末だけにして、選択肢は出さない */
    function release(k, onBox) {
      stop();
      var was = held, who = id;
      held = false;
      if (drag) {
        var d = drag; drag = null;
        drop(); node = null; eatClick(); d.end();
        return;
      }
      drop(); node = null;
      if (!was) return;
      eatClick();
      /* 動かさずに離した → これまで通り選択肢を出す */
      if (k === "pointerup" && onBox) folderMenu(who);
    }
    ["pointerup", "pointercancel", "pointerleave"].forEach(function (k) {
      box.addEventListener(k, function () { release(k, true); });
    });
    /* 入れものに届かなかったぶんを拾う */
    ["pointerup", "pointercancel"].forEach(function (k) {
      window.addEventListener(k, function () { release(k, false); });
    });

    box.addEventListener("click", function (ev) {
      if (!eat) return;
      eat = false;
      clearTimeout(eatTimer);
      ev.stopPropagation();
      ev.preventDefault();
    }, true);
    box.addEventListener("contextmenu", function (ev) {
      if (ev.target.closest("[data-folder]")) ev.preventDefault();
    });
  }

  /* フォルダを長押ししたときの選択肢 */
  function folderMenu(id) {
    var e = exById(id);
    if (!e) return;
    var n = (browseAll || []).filter(function (x) { return x.exId === id; }).length;

    sheet('<div class="panel-head"><h3>' + esc(e.name) + "</h3>"
      + '<button class="iconbtn" id="fmClose" aria-label="閉じる"><svg><use href="#i-x"/></svg></button></div>'
      + '<div class="panel-body"><div class="stack">'
      + '<button class="rowbtn" id="fmOpen"><div><b>開く</b><span>'
      + n + " 点" + ((e.cat || "").trim() ? "　" + esc((e.cat || "").trim()) : "") + "</span></div>"
      + '<svg><use href="#i-chev"/></svg></button>'
      + '<button class="rowbtn" id="fmShare"><div><b>ダウンロード・共有</b>'
      + "<span>写真とメモをZIPで。AirDrop・LINE・メールへも送れます</span></div>"
      + '<svg><use href="#i-share"/></svg></button>'
      + '<button class="rowbtn" id="fmEdit"><div><b>名前と設定を変える</b>'
      + "<span>名前・カテゴリ・日付・場所・メモ</span></div>"
      + '<svg><use href="#i-book"/></svg></button>'
      + '<button class="rowbtn danger-row" id="fmDel"><div><b>削除する</b>'
      + "<span>中の写真・録音・メモもいっしょに消えます</span></div>"
      + '<svg><use href="#i-x"/></svg></button>'
      + "</div></div>", "dialog");

    $("fmClose").onclick = closeSheet;
    $("fmOpen").onclick = function () { closeSheet(); openFolder(id); };
    $("fmShare").onclick = function () { closeSheet(); exportNotes(id); };
    $("fmEdit").onclick = function () { closeSheet(); newExDialog(e); };
    $("fmDel").onclick = function () { closeSheet(); killFolder(e); };
  }

  /* フォルダを、開いていなくても消せるようにする */
  function killFolder(e) {
    askYesNo({
      title: "「" + e.name + "」を削除",
      body: "このフォルダと、その中の写真・録音・メモをすべて消します。取り消せません。",
      ok: "すべて削除する"
    }, function () {
      DB.byEx(e.id).then(function (list) {
        var kill = [];
        list.forEach(function (it) {
          kill.push(["items", it.id]);
          if (it.blobId) kill.push(["blobs", it.blobId]);
          if (it.thumbId && it.thumbId !== it.blobId) kill.push(["blobs", it.thumbId]);
        });
        kill.push(["exhibitions", e.id]);
        return DB.delMany(kill);
      }).then(function () {
        exs = exs.filter(function (x) { return x.id !== e.id; });
        if (curEx === e.id) { curEx = null; remember("ex", ""); }
        return goShelf();
      }).then(function () {
        gauge();
        toast("削除しました");
      }).catch(function (er) { toast(why(er), true); });
    });
  }

  /* 棚。いまのカテゴリのフォルダが並ぶ。
     検索・タグ・★を使ったときは、フォルダではなく中身の写真を横断して出す */
  function paintShelf(stage, seq) {
    var all = browseAll || [];
    var q = normQ(query);
    var digging = !!(q || shelfTag || favOnly);

    function inCat(e) {
      if (!e) return false;
      var c = (e.cat || "").trim();
      if (curCat === "none") return !c;
      if (curCat === "all") return true;
      return c === curCat;
    }

    var cover = {}, counts = {}, favs = {}, byEx = {};
    all.forEach(function (it) {
      counts[it.exId] = (counts[it.exId] || 0) + 1;
      if (it.fav) favs[it.exId] = (favs[it.exId] || 0) + 1;
      (byEx[it.exId] || (byEx[it.exId] = [])).push(it);
    });
    /* 表紙は、そのフォルダを開いたとき左上に来る写真。
       並べ替えると表紙もついてくる */
    Object.keys(byEx).forEach(function (ex) {
      var rows = sortItems(byEx[ex]);
      for (var i = 0; i < rows.length; i++) {
        /* 動画も、表紙の絵があれば表紙になれる */
        if (rows[i].kind === "photo" || hasPoster(rows[i])) { cover[ex] = rows[i]; return; }
      }
    });
    /* 表紙の無い動画しか入っていないフォルダは、ここで表紙を作りにいく。
       できたら描き直す（フォルダを開かなくても表紙が出るように） */
    posterSweep(all.filter(function (it) { return it.kind === "video" && !hasPoster(it) && !cover[it.exId]; }));

    var folders = sortFolders(exs, favs).filter(function (e) {
      if (!inCat(e)) return false;
      if (shelfTag || favOnly) return false;
      if (!q) return true;
      var hay = (e.name || "") + " " + (e.venue || "") + " " + (e.note || "")
        + " " + (e.date || "") + " " + (e.cat || "");
      return hay.toLowerCase().indexOf(q) >= 0;
    });

    var hits = [];
    if (digging) {
      hits = all.filter(function (it) {
        if (!inCat(exById(it.exId))) return false;
        if (favOnly && !it.fav) return false;
        if (shelfTag && (it.tags || []).indexOf(shelfTag) < 0) return false;
        if (!q) return true;
        var hay = (it.memo || "") + " " + (it.tags || []).join(" ") + " " + fieldText(it);
        return hay.toLowerCase().indexOf(q) >= 0;
      });
      hits = sortItems(hits).slice(0, 90);
    }

    /* いまのカテゴリで使われているタグ */
    var tc = {};
    all.forEach(function (it) {
      if (!inCat(exById(it.exId))) return;
      (it.tags || []).forEach(function (t) { tc[t] = (tc[t] || 0) + 1; });
    });
    var tks = Object.keys(tc).sort(function (a, b) {
      return tc[b] - tc[a] || a.localeCompare(b, "ja");
    });

    var need = [];
    folders.forEach(function (e) { if (cover[e.id]) need.push(cover[e.id].thumbId || cover[e.id].blobId); });
    hits.forEach(function (it) { if (it.thumbId || it.blobId) need.push(it.thumbId || it.blobId); });
    /* ボードの1ページ目に貼ってあるぶんも先に用意する。
       これが無いと、下絵が一部しか出ない */
    boards.forEach(function (bd) {
      ((pagesOf(bd)[0] || {}).cards || []).forEach(function (c) {
        var it = anyItem(c.itemId);
        if (it && (it.thumbId || it.blobId)) need.push(it.thumbId || it.blobId);
      });
    });

    ensureUrls(need).then(function () {
      if (seq !== paintSeq) return;
      var out = [];

      /* タグの一覧は並べない。いま何で絞っているかだけ出す */
      if (shelfTag || favOnly || q) {
        var marks = [];
        if (shelfTag) marks.push('<button class="hash" data-stag="" aria-pressed="true">#' + esc(shelfTag)
          + '<span class="n">' + (tc[shelfTag] || 0) + '</span><span class="clearx">×</span></button>');
        if (favOnly) marks.push('<button class="hash" id="clrFav" aria-pressed="true">★ だけ'
          + '<span class="clearx">×</span></button>');
        if (q) marks.push('<button class="hash" id="clrQ" aria-pressed="true">「' + esc(query.trim()) + '」'
          + '<span class="clearx">×</span></button>');
        out.push('<div class="shelfsec tagsec"><div class="hashrow">' + marks.join("") + "</div></div>");
      }

      if (folders.length) {
        out.push('<div class="shelfsec"><div class="label">フォルダ<span class="n">' + folders.length + "</span></div>");
        out.push(shelfView === "sq" ? '<div class="sqgrid">' : '<div class="frows">');
        folders.forEach(function (e) {
          var cv = cover[e.id];
          var src = cv ? urlCache[cv.thumbId || cv.blobId] : "";
          var sub = [];
          if (curCat === "all" && (e.cat || "").trim()) sub.push((e.cat || "").trim());
          if (e.date) sub.push(e.date);
          if (e.venue) sub.push(e.venue);

          if (shelfView === "sq") {
            out.push('<div class="fsqwrap"><button class="fsq" data-folder="' + esc(e.id) + '">'
              + '<span class="fsqimg"' + (src ? ' style="background-image:url(' + src + ')"' : "") + ">"
              + '<span class="fsqn">' + (counts[e.id] || 0) + "</span>"
              + (favs[e.id] ? '<span class="fsqstar">★' + favs[e.id] + "</span>" : "")
              + "</span>"
              + '<span class="fsqname">' + esc(e.name) + "</span>"
              + '<span class="fsqsub">' + esc(sub.join(" · ")) + "</span></button>"
              + '<button class="fmore" data-more="' + esc(e.id) + '" aria-label="'
              + esc(e.name) + 'の操作">…</button></div>');
          } else {
            out.push('<div class="frowwrap"><button class="folderrow" data-folder="' + esc(e.id) + '">'
              + (src ? '<img class="fthumb" src="' + src + '" alt="">' : '<span class="fthumb"></span>')
              + '<span class="fmid"><span class="fname">' + esc(e.name) + "</span>"
              + '<span class="fsub">' + esc(sub.join(" · ")) + "</span></span>"
              + '<span class="fcount">' + (counts[e.id] || 0)
              + (favs[e.id] ? '<i class="fstar">★' + favs[e.id] + "</i>" : "") + "</span></button>"
              + '<button class="fmore" data-more="' + esc(e.id) + '" aria-label="'
              + esc(e.name) + 'の操作">…</button></div>');
          }
        });
        out.push("</div>");
        out.push("</div>");
      } else if (!digging) {
        out.push('<div class="bnone">このカテゴリにはまだフォルダがありません</div>');
      }

      /* ボードはフォルダを跨ぐものなので、カテゴリでは絞らない */
      if (boards.length && !digging) {
        out.push('<div class="shelfsec"><div class="label">クリップボード<span class="n">' + boards.length + "</span></div>");
        out.push('<div class="bdgrid">');
        boards.slice().sort(function (x, y) { return (y.upAt || 0) - (x.upAt || 0); }).forEach(function (bd) {
          var sz = paperSize(bd);
          /* 1ページ目の中身を、そのままの置きかたで小さく描く。
             白い紙だけ並んでいても、どのボードか見分けがつかない */
          var pg = pagesOf(bd)[0] || { cards: [] };
          var mini = "";
          (pg.cards || []).forEach(function (c, i) {
            var it = isText(c) ? null : anyItem(c.itemId);
            var src = it ? urlCache[it.thumbId || it.blobId] : "";
            if (!isText(c) && !src) return;
            mini += '<span class="bdbit' + (isText(c) ? " tx" : (cutOf(c) ? " cut" : "")) + '"'
              + ' style="left:' + (c.x * 100) + "%;top:" + (c.y * 100) + "%;width:" + (c.w * 100) + "%;"
              + (isText(c) ? "" : cardFrame(it, c))
              + "transform:translate(-50%,-50%) rotate(" + (c.rot || 0) + 'deg);z-index:' + (i + 1) + '">'
              + (isText(c) ? txInner(c) : cardInner(it, src, c)) + "</span>";
          });
          /* 貼ってあるのに1枚も描けないときは、写真がまだ届いていない。
             真っ白な紙だけ出して黙っていると、壊れたように見える */
          if (!mini && (boardCount(bd) || boardWords(bd))) mini = '<span class="bdwait">写真を取り寄せ中</span>';
          out.push('<div class="bdwrap"><button class="bdcard" data-board="' + esc(bd.id) + '">'
            + '<span class="bdpaper" style="aspect-ratio:' + sz.w + "/" + sz.h + '">' + mini + "</span>"
            + '<span class="bdname">' + esc(bd.name) + "</span>"
            + '<span class="bdsub">' + esc(paperName(bd)) + " · " + esc(boardSub(bd)) + "</span>"
            + "</button>"
            + '<button class="fmore" data-bmore="' + esc(bd.id) + '" aria-label="'
            + esc(bd.name) + 'の操作">…</button></div>');
        });
        out.push("</div></div>");
      }

      if (digging) {
        out.push('<div class="shelfsec"><div class="label">写真・メモ<span class="n">'
          + hits.length + (hits.length >= 90 ? "+" : "") + "</span></div>");
        if (!hits.length) out.push('<div class="bnone">見つかりませんでした</div>');
        else {
          out.push('<div class="hitgrid">');
          hits.forEach(function (it) {
            var ex = exById(it.exId);
            var src = urlCache[it.thumbId || it.blobId];
            var inner;
            if (it.kind === "photo" && src) inner = '<img src="' + src + '" loading="lazy" alt="">';
            else if (it.kind === "video" && src) inner = hasPoster(it) ? '<img src="' + src + '" loading="lazy" alt="">'
              : '<video src="' + src + '#t=0.1" preload="metadata" muted playsinline></video>';
            else if (it.kind === "file") inner = '<div class="htext hfile">' + esc(fileMark(it)) + "<br>" + esc((it.name || "").slice(0, 40)) + "</div>";
            else inner = '<div class="htext">' + esc((it.memo || "（メモなし）").slice(0, 60)) + "</div>";
            out.push('<button class="hit" data-hit="' + esc(it.id) + '" data-hitex="' + esc(it.exId) + '">'
              + inner + '<span class="hwhere">' + esc(ex ? ex.name : "") + "</span></button>");
          });
          out.push("</div>");
        }
        out.push("</div>");
      }

      stage.innerHTML = out.join("");
      /* 下絵の中の文字も、紙の幅から大きさが決まる */
      sizeText();
      wireFolderHold(stage);
      var cf = $("clrFav");
      if (cf) cf.onclick = function () {
        favOnly = false;
        var fb = $("btnFav"); if (fb) fb.setAttribute("aria-pressed", "false");
        paintStage();
      };
      var cq = $("clrQ");
      if (cq) cq.onclick = function () { query = ""; $("q").value = ""; paintStage(); };
    });
  }

  function paintStage() {
    var stage = $("stage"), seq = ++paintSeq;
    if (!booted) return;
    /* 並べ替えの分身が残っていたら掃く。終わりは取りこぼさない作りに
       してあるが、残ると指の下でもない絵が画面に貼りついたままになり、
       壊れたように見えるので、描き直すたびに念のため */
    Array.prototype.forEach.call(document.querySelectorAll(".dragghost"), function (g) {
      try { g.remove(); } catch (e) {}
    });

    if (screen === "board") { paintBoard(stage, seq); return; }
    if (!exs.length && !boards.length) { stage.innerHTML = welcome(); return; }
    if (screen === "shelf") { paintShelf(stage, seq); return; }

    var list = visible();
    if (!list.length) {
      if (items.length) {
        stage.innerHTML = '<div class="nothing">この条件に合う写真はありません。</div>';
      } else {
        stage.innerHTML = '<div class="blank"><h2>' + esc((exById(curEx) || {}).name || "") + " はまだ空です</h2>"
          + "<p>" + plusWhere() + ' <span class="inlineplus">＋</span> から、撮る・写真・音声・動画・書類・メモを追加できます。'
          + "現場ではまず撮って放り込むだけで大丈夫です。整理は帰ってからまとめてやれます。</p></div>";
      }
      return;
    }

    var need = list.map(function (it) {
      return viewMode === "feed" ? it.blobId : (it.thumbId || it.blobId);
    });
    ensureUrls(need).then(function () {
      if (seq !== paintSeq) return;
      posterSweep(list);
      if (viewMode === "feed") { stage.innerHTML = feedHtml(list); wireFeed(list); return; }
      var html = '<div class="sheetgrid">';
      list.forEach(function (it, n) {
        var pips = "";
        if (it.fav) pips += '<span class="pip fav"><svg><use href="#i-star"/></svg></span>';
        if (it.memo) pips += '<span class="pip"><svg><use href="#i-note"/></svg></span>';
        var src = urlCache[it.thumbId || it.blobId];
        var body;
        if (it.kind === "photo") {
          body = src ? '<img src="' + src + '" loading="lazy" decoding="async" alt="">' : '<div class="mediatile"></div>';
        } else if (it.kind === "video") {
          body = !src ? '<div class="mediatile"></div>'
            : hasPoster(it) ? '<img src="' + src + '" loading="lazy" decoding="async" alt="">'
            : '<video src="' + src + '#t=0.1" preload="metadata" muted playsinline></video>';
          pips += '<span class="pip"><svg><use href="#i-vid"/></svg></span>';
        } else if (it.kind === "text") {
          body = '<div class="texttile">'
            + '<div class="tt">' + (it.memo ? esc(it.memo) : '<span class="ttempty">（空のメモ）</span>') + "</div></div>";
        } else if (it.kind === "file") {
          body = fileTile(it);
          pips += '<span class="pip"><svg><use href="#i-doc"/></svg></span>';
        } else {
          var bars = "";
          for (var k = 0; k < 16; k++) {
            var h = 18 + ((it.id.charCodeAt(k % it.id.length) * 7) % 80);
            bars += '<i style="height:' + h + '%"></i>';
          }
          body = '<div class="mediatile"><div class="kindlabel">VOICE MEMO</div><div class="wave">' + bars + "</div>"
            + '<div class="dur">' + clock(it.durMs) + "</div></div>";
          pips += '<span class="pip"><svg><use href="#i-mic"/></svg></span>';
        }
        var tg = (it.tags || [])[0] || "";
        var on = !!picked[it.id];
        html += '<button class="frame' + (picking ? " picking" : "") + '" data-open="' + esc(it.id) + '"'
          + (picking ? ' aria-pressed="' + on + '"' : "") + ">"
          + body
          + (tg ? '<span class="brandstrip">#' + esc(tg) + "</span>" : "")
          + '<span class="pips">' + pips + "</span>"
          + (picking ? '<span class="tick">' + (on ? "✓" : "") + "</span>" : "")
          + "</button>";
      });
      html += "</div>";
      stage.innerHTML = html;
      wireItemHold(stage);
      pickBar();
    });
  }

  /* 写真を長押しすると、その1枚が持ち上がる。
     そのまま指を動かせば並べ替え、指を離せば「選ぶ」に入る。
     iPhoneのホーム画面と同じで、どちらも長押しから始まる */
  function wireItemHold(box) {
    if (box._itemwired) return;
    box._itemwired = true;
    var timer = null, sx = 0, sy = 0, held = false, id = null, node = null, drag = null;

    /* 長押しや並べ替えのあとに続くクリックを、1回だけ飲み込む。
       飲み込む約束を held で代用していたせいで、並べ替えのあと
       クリックが来ないときに held が立ったまま残り、
       次に押した1回（別の画面のフォルダなど）が消えていた。
       来なければ、すぐに忘れる */
    var eat = false, eatTimer = null;
    function eatClick() {
      eat = true;
      clearTimeout(eatTimer);
      eatTimer = setTimeout(function () { eat = false; }, 400);
    }

    function lift(n) {
      n.classList.add("lifted");
      if (navigator.vibrate) { try { navigator.vibrate(12); } catch (x) {} }
    }
    function drop() {
      if (node) node.classList.remove("lifted");
    }

    /* 写真をつまむと、ブラウザが「画像を持ち出す」動作を始めて
       指の追跡が打ち切られてしまう。これを止める */
    box.addEventListener("dragstart", function (e) { e.preventDefault(); });
    /* 持ち上がっているあいだは、指で動かしても画面をスクロールさせない。
       touch-action だけでは、指が動き出したあとに変えても間に合わない */
    box.addEventListener("touchmove", function (e) {
      if (held) e.preventDefault();
    }, { passive: false });

    var byMouse = false;
    box.addEventListener("pointerdown", function (e) {
      var f = e.target.closest("[data-open]");
      if (!f) return;
      id = f.getAttribute("data-open"); node = f;
      sx = e.clientX; sy = e.clientY; held = false; drag = null;
      byMouse = mouseLike(e);
      clearTimeout(timer);
      timer = setTimeout(function () { held = true; lift(f); }, 450);
    });

    box.addEventListener("pointermove", function (e) {
      /* 押していないときと、前の画面のタイルを覚えたままのときは何もしない。
         棚とフォルダは同じ入れものを使うので、写真を押したあと棚に戻って
         マウスを動かしただけで、消えたタイルの並べ替えが始まり、
         次に押したフォルダが開かなかった（v128 で直した） */
      if (!node || !node.isConnected || (byMouse && !e.buttons)) return;
      var far = Math.abs(e.clientX - sx) > 9 || Math.abs(e.clientY - sy) > 9;
      if (!held) {
        if (!far) return;
        clearTimeout(timer);
        /* マウスなら、待たずにそのまま並べ替えへ */
        if (!byMouse || !node || picking) return;
        held = true; lift(node);
      }
      /* 持ち上がっている状態で動かしたら、並べ替えに入る */
      if (!drag && far && !picking && node && node.parentNode
          && node.parentNode.classList.contains("sheetgrid")) {
        try { box.setPointerCapture(e.pointerId); } catch (x) {}
        drag = beginReorder(node);
      }
      if (drag) { e.preventDefault(); drag.move(e.clientX, e.clientY); }
    });

    /* onBox は、タイルの上で離したときだけ true。
       窓ぜんたいで拾ったぶんは後始末だけにして、
       「選ぶ」に入れたりはしない */
    function release(k, onBox) {
      clearTimeout(timer);
      var was = held;
      held = false;
      if (drag) { var d = drag; drag = null; drop(); node = null; eatClick(); d.end(); return; }
      if (was && k === "pointerup" && onBox) {
        /* 動かさずに離した → これまで通り「選ぶ」に入る */
        drop();
        eatClick();
        if (!picking) { picking = true; picked = {}; }
        picked[id] = true;
        node = null;
        paintStage();
        return;
      }
      drop();
      node = null;
    }
    ["pointerup", "pointercancel", "pointerleave"].forEach(function (k) {
      box.addEventListener(k, function () { release(k, true); });
    });
    /* 入れものに届かなかったぶんを拾う。持ち上がってもいないのに
       走らせても何も起きないので、素通しでよい */
    ["pointerup", "pointercancel"].forEach(function (k) {
      window.addEventListener(k, function () { release(k, false); });
    });

    /* 長押し・並べ替えのあとに続くクリックは飲み込む */
    box.addEventListener("click", function (e) {
      if (!eat) return;
      eat = false;
      clearTimeout(eatTimer);
      e.preventDefault(); e.stopPropagation();
    }, true);
    box.addEventListener("contextmenu", function (e) {
      if (e.target.closest("[data-open]")) e.preventDefault();
    });
  }

  /* 並べ替えの本体。指の下に分身を置いて、近いタイルの前か後ろに
     本体を差し込む。並びはその場で組み変わるので、置いた先が目で分かる */
  function beginReorder(node, opt) {
    var o = opt || {};
    var grid = node.parentNode;
    var r = node.getBoundingClientRect();
    var ghost = node.cloneNode(true);
    /* フォルダは、札の形そのものが手がかりになる。
       もとの組み方を残したまま分身にする */
    ghost.className = (o.keep ? node.className.replace(/\blifted\b/g, " ") + " " : "") + "dragghost";
    ghost.style.width = r.width + "px";
    ghost.style.height = r.height + "px";
    document.body.appendChild(ghost);
    node.classList.add("ghosted");
    grid.classList.add("reordering");

    /* 画面のふちに寄せたら、ひとりでにスクロールする。
       ふちは画面の端ではなく、上の帯の下と下の帯の上。
       帯は居座っているので、画面の端で測るとその裏が当たり判定になり、
       いくら寄せてもスクロールが始まらない */
    var edge = 0, lastX = 0, lastY = 0;
    function zone() {
      var head = document.querySelector("header.top");
      var dock = document.querySelector(".dock .tabbar") || document.querySelector(".dock");
      var top = head ? head.getBoundingClientRect().bottom : 0;
      var bot = dock ? dock.getBoundingClientRect().top : window.innerHeight;
      if (!(bot > top + 80)) { top = 0; bot = window.innerHeight; }
      return { top: top, bot: bot };
    }
    var tick = setInterval(function () {
      if (!edge) return;
      var was = window.scrollY;
      window.scrollBy(0, edge);
      /* 動いたぶんタイルもずれるので、指が止まっていても置き場所を見直す */
      if (window.scrollY !== was) place(lastX, lastY);
    }, 16);

    function place(x, y) {
      lastX = x; lastY = y;
      ghost.style.left = x + "px";
      ghost.style.top = y + "px";

      var z = zone(), band = 64;
      /* ふちに食い込んだ深さで速さを変える。端ほど速い */
      if (y < z.top + band) edge = -Math.ceil(Math.min(1, (z.top + band - y) / band) * 14);
      else if (y > z.bot - band) edge = Math.ceil(Math.min(1, (y - (z.bot - band)) / band) * 14);
      else edge = 0;

      /* いま指が乗っているタイルだけを見る。いちばん近いタイルを探す
         やり方だと、行き過ぎたときに隣の行を拾って、並びが行き来してしまう */
      var over = null;
      Array.prototype.forEach.call(grid.children, function (t) {
        if (t === node) return;
        var b = t.getBoundingClientRect();
        if (x >= b.left && x <= b.right && y >= b.top && y <= b.bottom) over = t;
      });
      if (!over) return;
      var b = over.getBoundingClientRect();
      /* 左半分なら手前、右半分なら後ろに入れる。
         縦一列に並べているときは、上半分と下半分で見る */
      grid.insertBefore(node, o.vert
        ? (y > b.top + b.height / 2 ? over.nextSibling : over)
        : (x > b.left + b.width / 2 ? over.nextSibling : over));
    }

    /* 終わりは一度だけ。下の見張りと、呼び出し側からの end が
       両方来ても、二度は走らせない */
    var done = false;
    function finish() {
      if (done) return;
      done = true;
      unwatch();
      clearInterval(tick);
      try { ghost.remove(); } catch (x) {}
      node.classList.remove("ghosted");
      grid.classList.remove("reordering");
      (o.save || saveOrder)(grid);
    }

    /* 離した合図が、並べ替えの入れものまで届かないことがある。
       押さえ（setPointerCapture）が効かなかった、画面の外で離した、
       別の窓に移った、など。届かないと分身が画面に残り、
       並べた結果も残らないので、窓ぜんたいでも離れたことを見張る。
       取りこぼしを拾うだけなので、捕まえる側（capture）で聞く */
    function watcher() { finish(); }
    /* 窓そのものが前面でなくなったときだけ終わらせる。
       blur は捕まえる側（capture）で聞いてはいけない。
       ページの中のボタンがフォーカスを失っただけでも窓まで降りてきて、
       動かしている最中に打ち切られてしまう */
    function away() { if (!document.hasFocus()) finish(); }
    function unwatch() {
      window.removeEventListener("pointerup", watcher, true);
      window.removeEventListener("pointercancel", watcher, true);
      window.removeEventListener("blur", away);
    }
    window.addEventListener("pointerup", watcher, true);
    window.addEventListener("pointercancel", watcher, true);
    window.addEventListener("blur", away);

    return { move: place, end: finish };
  }

  /* 並べた結果を残す。絞り込みで隠れているものを巻き込まないよう、
     いま見えているものが元から持っていた番号を、順番だけ入れ替えて配り直す */
  function saveOrder(grid) {
    var rows = [];

    /* まだ番号がないなら、いまの並びを土台にして全部に振る */
    if (items.some(function (x) { return typeof x.ord !== "number"; })) {
      sortItems(items.slice()).forEach(function (it, i) {
        it.ord = i; rows.push(["items", it]);
      });
    }

    var ids = Array.prototype.slice.call(grid.children)
      .map(function (n) { return n.getAttribute("data-open"); })
      .filter(Boolean);
    var seen = ids.map(itemById).filter(Boolean);
    var slots = seen.map(function (it) { return it.ord; }).sort(function (a, b) { return a - b; });
    seen.forEach(function (it, i) {
      if (it.ord !== slots[i]) { it.ord = slots[i]; }
      rows.push(["items", it]);
    });

    sortMode = "mine";
    remember("sort", "mine");
    var sb = $("btnSort");
    if (sb) sb.textContent = sortLabel();
    DB.putMany(rows).then(function () {
      syncBrowse(rows.map(function (r) { return r[1]; }));
      paintRail(); paintStage();
      toast("この並びで覚えました");
    }).catch(function (e) { toast(why(e), true); paintStage(); });
  }

  /* フォルダを並べた結果を残す。番号はフォルダそのものに持たせるので、
     ほかの端末にも同期で伝わる。絞り込みで隠れているぶんを
     巻き込まないよう、見えているものが元から持っていた番号を配り直す */
  function saveFolderOrder(cont) {
    var rows = [];

    /* まだ番号がないなら、いまの並びを土台にして全部に振る */
    if (exs.some(function (x) { return typeof x.ord !== "number"; })) {
      sortFolders(exs.slice(), {}).forEach(function (e, i) {
        e.ord = i; rows.push(["exhibitions", e]);
      });
    }

    var ids = Array.prototype.slice.call(cont.children)
      .map(function (n) {
        var b = n.querySelector("[data-folder]");
        return b ? b.getAttribute("data-folder") : "";
      }).filter(Boolean);
    var seen = ids.map(exById).filter(Boolean);
    var slots = seen.map(function (e) { return e.ord; }).sort(function (a, b) { return a - b; });
    seen.forEach(function (e, i) {
      if (e.ord !== slots[i]) e.ord = slots[i];
      rows.push(["exhibitions", e]);
    });

    sortMode = "mine";
    remember("sort", "mine");
    var sb = $("btnSort");
    if (sb) sb.textContent = sortLabel();
    DB.putMany(rows).then(function () {
      touched();
      paintRail(); paintStage();
      toast("この並びで覚えました");
    }).catch(function (e) { toast(why(e), true); paintStage(); });
  }

  /* 選んでいる間、下に出る帯 */
  function pickBar() {
    var bar = $("pickbar");
    if (!picking) { if (bar) bar.remove(); return; }
    if (!bar) {
      bar = document.createElement("div");
      bar.className = "pickbar";
      bar.id = "pickbar";
      document.body.appendChild(bar);
    }
    var n = pickCount();
    bar.innerHTML = '<span class="pn">' + n + " 件</span>"
      + '<button data-pk="all">すべて</button>'
      + '<button data-pk="share"' + (n ? "" : " disabled") + ">共有</button>"
      + '<button data-pk="tag"' + (n ? "" : " disabled") + ">タグ</button>"
      + '<button data-pk="move"' + (n ? "" : " disabled") + ">移す</button>"
      + '<button data-pk="del" class="bad"' + (n ? "" : " disabled") + ">削除</button>"
      + '<button data-pk="off" class="off">やめる</button>';
    var dock = document.querySelector(".dock");
    bar.style.bottom = ((dock ? Math.round(dock.getBoundingClientRect().height) : 92) + 10) + "px";
    Array.prototype.forEach.call(bar.querySelectorAll("[data-pk]"), function (b) {
      b.onclick = function () { pickAct(b.getAttribute("data-pk")); };
    });
    placeQuick();
  }

  function pickOff() {
    picking = false; picked = {};
    var bar = $("pickbar");
    if (bar) bar.remove();
    paintStage();
    placeQuick();
  }

  function pickAct(k) {
    var ids = pickedIds();
    var list = items.filter(function (it) { return picked[it.id]; });
    if (k === "off") { pickOff(); return; }
    if (k === "all") {
      var vis = visible();
      var everyone = vis.every(function (it) { return picked[it.id]; });
      picked = {};
      if (!everyone) vis.forEach(function (it) { picked[it.id] = true; });
      paintStage();
      return;
    }
    if (!ids.length) return;
    if (k === "share") {
      var ex = exById(curEx);
      if (ex) exportSheet(ex, list, true);
      return;
    }
    if (k === "tag") { tagPrompt(ids); return; }
    if (k === "move") { moveSheet(list); return; }
    if (k === "del") {
      askYesNo({
        title: ids.length + " 件を削除",
        body: "選んだものを消します。取り消せません。",
        ok: "削除する"
      }, function () {
        var kill = [];
        list.forEach(function (it) {
          kill.push(["items", it.id]);
          if (it.blobId) kill.push(["blobs", it.blobId]);
          if (it.thumbId && it.thumbId !== it.blobId) kill.push(["blobs", it.thumbId]);
        });
        DB.delMany(kill).then(function () {
          items = items.filter(function (it) { return !picked[it.id]; });
          if (browseAll) browseAll = browseAll.filter(function (it) { return !picked[it.id]; });
          toast(ids.length + " 件を削除しました");
          pickOff(); gauge();
        }).catch(function (e) { toast(why(e), true); });
      });
    }
  }

  /* 選んだものを別のフォルダへ移す（v128）。
     受け箱に撮りためたものを、あとで振り分けるときに使う。
     写真そのものは動かさず、記録の「どのフォルダか」だけを書き替える */
  function moveSheet(list) {
    if (!list.length) return;
    sheet('<div class="panel-head"><h3>' + list.length + " 件を移す</h3>"
      + '<button class="iconbtn" id="mvClose" aria-label="閉じる"><svg><use href="#i-x"/></svg></button></div>'
      + '<div class="panel-body">' + folderRows(null, curEx) + "</div>", "dialog");
    $("mvClose").onclick = closeSheet;
    wireFolderRows($("panel"), function (id) {
      var go = id ? Promise.resolve(exById(id)) : inboxFolder();
      go.then(function (to) {
        if (!to) throw new Error("移す先のフォルダが見つかりませんでした。");
        var rows = list.map(function (it) { it.exId = to.id; return ["items", it]; });
        return DB.putMany(rows).then(function () {
          var gone = {};
          list.forEach(function (it) { gone[it.id] = 1; });
          items = items.filter(function (it) { return !gone[it.id]; });
          if (browseAll) browseAll.forEach(function (x) { if (gone[x.id]) x.exId = to.id; });
          closeSheet();
          toast(list.length + " 件を「" + to.name + "」へ移しました");
          pickOff(); paint();
        });
      }).catch(function (e) { toast(why(e), true); });
    });
  }

  function welcome() {
    return '<div class="blank">'
      + "<h2>写真・音声・動画を、ひとつのフォルダに</h2>"
      + "<p>展示会・案件・旅行・議事録。ひとまとまりごとにフォルダを作って、"
      + "その場で撮ったものを放り込んでいきます。手が離せないときは声で残せます。</p>"
      + '<ol class="steps">'
      + '<li><span class="k">01</span><div><b>フォルダをつくる</b>'
      + "<span>ひとつの案件・旅行・会議につき、ひとつ。テンプレートを選ぶと、名前とメモの形が最初から入ります。</span></div></li>"
      + '<li><span class="k">02</span><div><b>放り込む</b>'
      + "<span>" + plusWhere() + ' <span class="inlineplus">＋</span> から、撮る・写真・音声・動画・書類・メモ。数の上限はありません。</span></div></li>'
      + '<li><span class="k">03</span><div><b>カテゴリで絞り込む</b>'
      + "<span>「仕事」「旅」などの名前を付けておくと、この画面の上でそれを押したとき、そのフォルダだけが並びます。</span></div></li>"
      + '<li><span class="k">04</span><div><b>タグで拾う</b>'
      + "<span>写真1枚に何個でも。＃を押すと、フォルダをまたいで同じタグの写真が集まります。★だけを抜き出すこともできます。</span></div></li>"
      + "</ol>"
      + '<button class="cta" id="goNewEx">フォルダをつくる</button>'
      + (Shelf.linked() ? ""
          : '<p class="blanklog">別の端末でもう使っているなら、'
            + '<button class="linklike" id="goLogin">Googleでログイン</button>'
            + "すると、そのままの中身が出てきます。</p>")
      + "</div>";
  }

  /* ============================================================
     入力のふりわけ
     ============================================================ */
  document.addEventListener("click", function (ev) {
    var t = ev.target.closest("[data-t]");
    if (t) {
      var b = t.getAttribute("data-t");
      curTag = (curTag === b && b !== "all") ? "all" : b;
      paintRail(); paintStage(); return;
    }
    var c = ev.target.closest("[data-c]");
    if (c) {
      curCat = c.getAttribute("data-c");
      shelfTag = "";
      paintRail(); paintStage(); return;
    }
    var ta = ev.target.closest("[data-tagall]");
    if (ta) { tagSheet(ta.getAttribute("data-tagall")); return; }
    var g = ev.target.closest("[data-stag]");
    if (g) {
      var v = g.getAttribute("data-stag");
      shelfTag = (shelfTag === v) ? "" : v;
      paintStage(); return;
    }
    var mo = ev.target.closest("[data-more]");
    if (mo) { folderMenu(mo.getAttribute("data-more")); return; }
    var f = ev.target.closest("[data-folder]");
    if (f) { openFolder(f.getAttribute("data-folder")); return; }
    var h = ev.target.closest("[data-hit]");
    if (h) {
      var hid = h.getAttribute("data-hit");
      openFolder(h.getAttribute("data-hitex")).then(function () {
        setTimeout(function () { openItem(hid); }, 180);
      });
      return;
    }
    var o = ev.target.closest("[data-open]");
    if (o) {
      var oid = o.getAttribute("data-open");
      if (picking) {
        if (picked[oid]) delete picked[oid]; else picked[oid] = true;
        paintStage();
        return;
      }
      openItem(oid);
      return;
    }
    if (ev.target.id === "goNewEx") { newExDialog(); return; }
    if (ev.target.id === "goLogin") { teamSheet(); return; }
  });

  /* ボードの名前は、2回続けて押すと変えられる。
     スマホでは dblclick が来ないことがあるので、押した間隔で見る */
  var titleTapAt = 0;
  $("exPick").onclick = function () {
    if (screen === "folder") { goShelf(); return; }
    if (screen !== "board") return;
    var now = Date.now();
    if (now - titleTapAt > 400) { titleTapAt = now; return; }
    titleTapAt = 0;
    var bd = boardById(curBoard);
    if (!bd) return;
    askText({ title: "名前を変える", value: bd.name || "", ok: "決定" }, function (v) {
      if (v === bd.name) return;
      bd.name = v;
      saveBoard(bd, function () { paint(); });
    });
  };

  function clearSearch() {
    query = ""; $("q").value = "";
    favOnly = false;
    var fb = $("btnFav"); if (fb) fb.setAttribute("aria-pressed", "false");
  }

  /* 棚へ戻る。フォルダが並んでいるところ */
  function goShelf() {
    picking = false; picked = {};
    screen = "shelf"; curBoard = null; boardSel = ""; boardMulti = [];
    dropFix();
    clearSearch(); shelfTag = "";
    dropUrls(); items = [];
    return DB.all("items").then(function (all) { browseAll = all; }, function () {})
      .then(function () { paint(); gauge(); });
  }

  /* 棚でボードを押したら開く */
  document.addEventListener("click", function (ev) {
    var m = ev.target.closest("[data-bmore]");
    if (m) { boardMenu(m.getAttribute("data-bmore")); return; }
    var b = ev.target.closest("[data-board]");
    if (!b) return;
    openBoard(b.getAttribute("data-board"));
  });

  /* 棚のクリップボードの「…」。フォルダの「…」と同じ並び */
  function boardMenu(id) {
    var b = boardById(id);
    if (!b) return;
    sheet('<div class="panel-head"><h3>' + esc(b.name) + "</h3>"
      + '<button class="iconbtn" id="bmClose" aria-label="閉じる"><svg><use href="#i-x"/></svg></button></div>'
      + '<div class="panel-body"><div class="stack">'
      + '<button class="rowbtn" id="bmOpen"><div><b>開く</b><span>'
      + esc(paperName(b)) + "　" + esc(boardSub(b)) + "</span></div>"
      + '<svg><use href="#i-chev"/></svg></button>'
      + '<button class="rowbtn" id="bmPdf"><div><b>PDFにする</b></div>'
      + '<svg><use href="#i-doc"/></svg></button>'
      + '<button class="rowbtn" id="bmEdit"><div><b>名前と設定を変える</b>'
      + "<span>名前・紙の大きさ・向き</span></div>"
      + '<svg><use href="#i-book"/></svg></button>'
      + '<button class="rowbtn danger-row" id="bmDel"><div><b>削除する</b>'
      + "<span>貼ってあった写真そのものは、フォルダに残ります</span></div>"
      + '<svg><use href="#i-x"/></svg></button>'
      + "</div></div>", "dialog");
    $("bmClose").onclick = closeSheet;
    $("bmOpen").onclick = function () { closeSheet(); openBoard(id); };
    $("bmPdf").onclick = function () { closeSheet(); pdfSheet(b); };
    $("bmEdit").onclick = function () { closeSheet(); boardDialog(b); };
    $("bmDel").onclick = function () { closeSheet(); killBoard(b); };
  }
  function killBoard(e) {
    askYesNo({
      title: "「" + e.name + "」を削除",
      body: "クリップボードだけを消します。貼ってあった写真そのものは、フォルダに残ります。",
      ok: "削除する"
    }, function () {
      DB.del("boards", e.id).then(function () {
        boards = boards.filter(function (x) { return x.id !== e.id; });
        closeSheet();
        if (curBoard === e.id) goShelf(); else paint();
        toast("削除しました");
      }).catch(function (er) { toast(why(er), true); });
    });
  }

  /* フォルダを開く。中の写真・録音・メモが並ぶ */
  function openFolder(id) {
    if (!id) return Promise.resolve();
    picking = false; picked = {};
    dropFix();
    screen = "folder";
    curEx = id; remember("ex", curEx);
    curTag = "all"; clearSearch();
    return loadItems().then(function () { paint(); gauge(); });
  }
  $("q").oninput = function () { query = this.value; paintStage(); };
  window.addEventListener("popstate", function () { if (screen === "folder") goShelf(); });
  $("btnFav").onclick = function () {
    favOnly = !favOnly;
    this.setAttribute("aria-pressed", String(favOnly));
    paintStage();
  };
  $("btnSort").onclick = function () {
    var ls = sortList(), i = -1;
    for (var k = 0; k < ls.length; k++) if (ls[k].k === sortMode) i = k;
    sortMode = ls[(i + 1) % ls.length].k;
    remember("sort", sortMode);
    this.textContent = sortLabel();
    paintStage();
  };
  Array.prototype.forEach.call(document.querySelectorAll("[data-nav]"), function (b) {
    b.onclick = function () {
      var k = b.getAttribute("data-nav");
      if (k === "home") { if (screen !== "shelf") goShelf(); else window.scrollTo({ top: 0, behavior: "smooth" }); }
      else if (k === "tags") { tagSheet(screen === "folder" ? "folder" : "shelf"); return; }
      else if (k === "add") {
        if (screen === "board") boardAddMenu();
        else if (screen === "shelf") makeMenu();
        else addMenu();
        return;
      }
      else { menuDialog(); return; }
      markNav("home");
    };
  });
  function markNav(k) {
    Array.prototype.forEach.call(document.querySelectorAll("[data-nav]"), function (b) {
      b.setAttribute("aria-current", String(b.getAttribute("data-nav") === k));
    });
  }

  $("vGrid").onclick = function () {
    if (screen === "shelf") { shelfView = "sq"; remember("shelfview", "sq"); paintSearchHint(); paintStage(); }
    else setView("grid");
  };
  $("vFeed").onclick = function () {
    if (screen === "shelf") { shelfView = "list"; remember("shelfview", "list"); paintSearchHint(); paintStage(); }
    else setView("feed");
  };
  $("fileIn").onchange = function () { addPhotos(this.files); this.value = ""; };
  $("quickCam").onclick = function () { camera(); };
  window.addEventListener("resize", placeQuick);
  $("videoIn").onchange = function () { importMedia(this.files, "video"); this.value = ""; };
  $("audioIn").onchange = function () { importMedia(this.files, "audio"); this.value = ""; };
  $("docIn").onchange   = function () { importDocs(this.files); this.value = ""; };
  $("skinIn").onchange = function () { saveSkin(this.files && this.files[0]); this.value = ""; };

  /* 音声・動画の長さを読む。読めなければ0を返す */
  /* 動画の表紙。1コマ目あたりを小さなJPEGにする。
     動画そのものより軽いので先に届き、動画を読めない端末でも絵が出る */
  function videoPoster(blob) {
    return new Promise(function (ok) {
      var done = false, u = "", v = document.createElement("video");
      function fin(b) {
        if (done) return;
        done = true;
        try { v.removeAttribute("src"); v.load(); } catch (e) {}
        try { URL.revokeObjectURL(u); } catch (e) {}
        ok(b || null);
      }
      function grab() {
        var w = v.videoWidth, h = v.videoHeight;
        if (!w || !h) { fin(null); return; }
        var sc = Math.min(1, 400 / Math.max(w, h));
        var c = document.createElement("canvas");
        c.width = Math.round(w * sc); c.height = Math.round(h * sc);
        try { c.getContext("2d").drawImage(v, 0, 0, c.width, c.height); } catch (e) { fin(null); return; }
        try { c.toBlob(function (b) { fin(b); }, "image/jpeg", 0.72); } catch (e) { fin(null); }
      }
      v.muted = true; v.playsInline = true; v.setAttribute("playsinline", ""); v.setAttribute("muted", "");
      v.preload = "auto";
      var seekTo = function () {
        try { v.currentTime = Math.min(0.1, (v.duration || 1) / 2); } catch (e) { grab(); }
      };
      /* iPhone の Safari は、一度再生しないと絵を出さないことがある。
         音は出ないので、少しだけ再生して止めてから、0.1秒のところへ送る */
      v.onloadedmetadata = function () {
        var pp = null;
        try { pp = v.play(); } catch (e) {}
        if (pp && pp.then) pp.then(function () { v.pause(); seekTo(); }, seekTo);
        else seekTo();
      };
      v.onseeked = grab;
      v.onerror = function () { fin(null); };
      setTimeout(function () { fin(null); }, 8000);
      try { u = URL.createObjectURL(blob); v.src = u; } catch (e) { fin(null); }
    });
  }
  function hasPoster(it) { return it.kind === "video" && it.thumbId && it.thumbId !== it.blobId; }
  /* 表紙の無い動画に、あとから表紙を付ける。動画が手元にある端末だけがやれる。
     付けたら記録が新しくなるので、同期でほかの端末にも届く */
  var posterTried = {};
  function posterSweep(list) {
    var todo = (list || []).filter(function (it) {
      return it.kind === "video" && it.blobId && !posterTried[it.id];
    });
    if (!todo.length) return;
    var made = 0, i = 0;
    (function next() {
      if (i >= todo.length) { if (made) paint(); return; }
      var it = todo[i++];
      posterTried[it.id] = 1;
      DB.get("blobs", it.blobId).then(function (r) {
        if (!r || !r.blob) return null;
        var blob = r.blob;
        /* 同期で受け取った動画が「JPEG」の札で入っていたことがある（v116まで）。
           札が違うと再生も表紙作りもできないので、正しい札に貼り替える */
        var fix = null;
        if (it.mime && blob.type !== it.mime && /^image\//.test(blob.type || "")) {
          blob = new Blob([blob], { type: it.mime });
          fix = DB.putRaw("blobs", { id: it.blobId, blob: blob }).then(function () {
            if (urlCache[it.blobId]) { try { URL.revokeObjectURL(urlCache[it.blobId]); } catch (e) {} delete urlCache[it.blobId]; }
            made++;
          });
        }
        return Promise.resolve(fix).then(function () {
          if (hasPoster(it)) return null;
          return videoPoster(blob);
        }).then(function (pb) {
          if (!pb) return null;
          var tid = uid();
          it.thumbId = tid;
          return DB.putMany([["blobs", { id: tid, blob: pb }], ["items", it]]).then(function () { made++; });
        });
      }).catch(function () {}).then(next);
    })();
  }

  function mediaDuration(blob, isVideo) {
    return new Promise(function (res) {
      var url, el;
      try { url = URL.createObjectURL(blob); } catch (e) { res(0); return; }
      el = document.createElement(isVideo ? "video" : "audio");
      var done = function (ms) {
        try { URL.revokeObjectURL(url); } catch (e) {}
        el.src = "";
        res(ms);
      };
      var timer = setTimeout(function () { done(0); }, 6000);
      el.preload = "metadata";
      el.onloadedmetadata = function () {
        clearTimeout(timer);
        var d = el.duration;
        done(isFinite(d) && d > 0 ? Math.round(d * 1000) : 0);
      };
      el.onerror = function () { clearTimeout(timer); done(0); };
      el.src = url;
    });
  }

  /* PDF・文書・表・スライドなどを、そのままの形で持つ。中身は開かない */
  function importDocs(files) {
    if (!curEx) { toast("先に" + LL() + "をつくってください。", true); newExDialog(); return; }
    var list = Array.prototype.slice.call(files || []);
    if (!list.length) return;
    var exAt = curEx;
    var tAt = (curTag !== "all" && curTag !== "none") ? [curTag] : [];
    var total = list.reduce(function (a, f) { return a + (f.size || 0); }, 0);

    var done = 0, failed = 0, lastErr = "", added = [];
    progress(3);
    toast(list.length + " 件を取り込んでいます…（" + mb(total) + "）");
    var chain = Promise.resolve();
    list.forEach(function (f, n) {
      chain = chain.then(function () {
        var bid = uid();
        var rec = {
          id: uid(), exId: exAt, kind: "file",
          blobId: bid, thumbId: null,
          mime: f.type || "application/octet-stream",
          memo: "", tags: tAt.slice(), fav: false,
          bytes: f.size || 0, name: f.name || "",
          createdAt: Date.now() + n
        };
        return DB.putMany([
          ["blobs", { id: bid, blob: f }],
          ["items", rec]
        ]).then(function () {
          if (exAt === curEx) items.push(rec);
          if (browseAll) browseAll.push(rec);
          added.push(rec.id);
          done++;
        }, function (e) { failed++; lastErr = why(e); });
      }).then(function () {
        progress(3 + Math.round(((done + failed) / list.length) * 94));
      });
    });
    chain.then(function () {
      progress(100);
      if (exAt === curEx) { items.sort(function (x, y) { return (x.createdAt || 0) - (y.createdAt || 0); }); paint(); }
      gauge();
      if (failed && !done) toast(failed + " 件とも失敗：" + lastErr, true);
      else if (failed) toast(done + " 件を取り込み（" + failed + " 件失敗：" + lastErr + "）", true);
      else { toast(done + " 件を取り込みました（" + mb(total) + "）"); tagPrompt(added); }
    });
  }

  /* 端末にある音声・動画をそのまま取り込む。変換はしない */
  function importMedia(files, kind) {
    if (!curEx) { toast("先に" + LL() + "をつくってください。", true); newExDialog(); return; }
    var list = Array.prototype.slice.call(files || []);
    if (!list.length) return;
    var exAt = curEx;
    var tAt = (curTag !== "all" && curTag !== "none") ? [curTag] : [];
    var isVideo = kind === "video";
    var total = list.reduce(function (a, f) { return a + (f.size || 0); }, 0);

    var go = function () {
      var done = 0, failed = 0, lastErr = "", added = [];
      progress(3);
      toast(list.length + " 件を取り込んでいます…（" + mb(total) + "）");
      var chain = Promise.resolve();
      list.forEach(function (f, n) {
        chain = chain.then(function () {
          var dur = 0;
          return mediaDuration(f, isVideo).then(function (d) {
            dur = d;
            return isVideo ? videoPoster(f) : null;
          }).then(function (pb) {
            var bid = uid(), tid = pb ? uid() : (isVideo ? bid : null);
            var rec = {
              id: uid(), exId: exAt, kind: kind,
              blobId: bid, thumbId: tid,
              mime: f.type || (isVideo ? "video/mp4" : "audio/mp4"),
              memo: "", tags: tAt.slice(), fav: false,
              durMs: dur, bytes: f.size || 0,
              name: f.name || "",
              createdAt: Date.now() + n
            };
            var rows = [["blobs", { id: bid, blob: f }], ["items", rec]];
            if (pb) rows.unshift(["blobs", { id: tid, blob: pb }]);
            return DB.putMany(rows).then(function () {
              if (exAt === curEx) items.push(rec);
              if (browseAll) browseAll.push(rec);
              added.push(rec.id);
            });
          }).then(function () { done++; }, function (e) {
            failed++; lastErr = why(e);
          }).then(function () {
            progress(3 + Math.round(((done + failed) / list.length) * 94));
          });
        });
      });
      chain.then(function () {
        progress(100);
        items.sort(function (a, b) { return (a.createdAt || 0) - (b.createdAt || 0); });
        paint(); gauge();
        if (failed && !done) toast(failed + " 件とも失敗：" + lastErr, true);
        else if (failed) toast(done + " 件を取り込み（" + failed + " 件失敗：" + lastErr + "）", true);
        else { toast(done + " 件を取り込みました（" + mb(total) + "）"); tagPrompt(added); }
      });
    };

    if (total > 200 * 1024 * 1024) {
      askYesNo({
        title: "大きめのファイルです",
        body: "合計 " + mb(total) + " あります。端末の空き容量をそのぶん使います。取り込みますか。",
        ok: "取り込む", safe: true
      }, go);
    } else {
      go();
    }
  }

  /* ＋を押したときに出る選択肢 */
  function addMenu() {
    if (!curEx) { toast("先に" + LL() + "をつくってください。", true); newExDialog(); return; }
    var groups = [
      { g: "その場で撮る・録る", rows: [
        { k: "shoot", t: "写真を撮る", d: "アプリの中で撮影。カメラロールには残りません", i: "i-cam" },
        { k: "audio", t: "録音する",   d: "相手の説明をその場で（最長30分）",             i: "i-mic" },
        { k: "video", t: "録画する",   d: "動きをその場で（最長5分）",                    i: "i-vid" }
      ]},
      { g: onDesktop() ? "パソコンから取り込む（引っぱって落としてもOK）" : "端末から取り込む", rows: [
        { k: "pick",   t: "写真", d: onDesktop() ? "パソコンの中から。まとめて何枚でも" : "カメラロールから。まとめて何枚でも", i: "i-plus" },
        { k: "impVid", t: "動画", d: "撮りためた動画をそのまま。変換しません",       i: "i-vid" },
        { k: "impAud", t: "音声", d: "ボイスメモや録音ファイルをそのまま",           i: "i-mic" },
        { k: "impDoc", t: "書類", d: "PDF・文書・表・スライドなど。そのままの形で",   i: "i-doc" }
      ]},
      { g: "そのほか", rows: [
        { k: "text", t: "メモ", d: "写真なしで、文字だけ書き留める",              i: "i-note" },
        { k: "note", t: "新しいフォルダ", d: "いまのフォルダとは別に、新しく作ります", i: "i-book" }
      ]}
    ];
    sheet('<div class="panel-head"><h3>追加する</h3>'
      + '<button class="iconbtn" id="adClose" aria-label="閉じる"><svg><use href="#i-x"/></svg></button></div>'
      + '<div class="panel-body"><div class="stack">'
      + groups.map(function (gr) {
          return '<div class="stacklabel">' + esc(gr.g) + "</div>"
            + gr.rows.map(function (r) {
                return '<button class="rowbtn" data-add="' + r.k + '"><div><b>' + esc(r.t) + "</b>"
                  + "<span>" + esc(r.d) + "</span></div>"
                  + '<svg><use href="#' + r.i + '"/></svg></button>';
              }).join("");
        }).join("")
      + "</div></div>", "dialog");
    $("adClose").onclick = closeSheet;
    Array.prototype.forEach.call(document.querySelectorAll("[data-add]"), function (b) {
      b.onclick = function () {
        var k = b.getAttribute("data-add");
        closeSheet();
        if (k === "shoot") camera();
        else if (k === "pick") { fileWait(); $("fileIn").click(); }
        else if (k === "impVid") { fileWait(); $("videoIn").click(); }
        else if (k === "impAud") { fileWait(); $("audioIn").click(); }
        else if (k === "impDoc") { fileWait(); $("docIn").click(); }
        else if (k === "text") addTextMemo();
        else if (k === "note") newExDialog();
        else record(k);
      };
    });
  }


  /* ============================================================
     パソコンから放り込む
     ------------------------------------------------------------
     スマホは「追加」から選ぶが、パソコンでは Finder や
     エクスプローラから直接引っぱってくるほうが速い。
     落としたものは中身を見て、写真・動画・音声・書類に振り分ける。
     ============================================================ */
  /* 指ではなくマウスやトラックパッドで操る端末か。
     文言と、引っぱって落とす案内の出し分けに使う */
  function onDesktop() {
    try { return window.matchMedia("(hover: hover) and (pointer: fine)").matches; }
    catch (e) { return false; }
  }

  function isFileDrag(e) {
    var t = e.dataTransfer && e.dataTransfer.types;
    if (!t) return false;
    for (var i = 0; i < t.length; i++) if (t[i] === "Files") return true;
    return false;
  }

  /* 落ちてきたものを読む。フォルダごと落とされたら中まで辿り、
     その名前をフォルダ名の下書きに使う。
     entry は drop の瞬間にしか取れないので、その場で控える */
  function readDrop(dt) {
    var flat = Array.prototype.slice.call(dt.files || []);
    var items = dt.items;
    var entries = [];
    if (items && items.length && typeof items[0].webkitGetAsEntry === "function") {
      for (var i = 0; i < items.length; i++) {
        var e = items[i].webkitGetAsEntry();
        if (e) entries.push(e);
      }
    }
    if (!entries.length) return Promise.resolve({ files: flat, name: "" });
    var name = (entries.length === 1 && entries[0].isDirectory) ? entries[0].name : "";
    var hasDir = entries.some(function (e) { return e.isDirectory; });
    /* フォルダが混ざっているときだけ中まで辿る。
       そうでなければ dataTransfer.files のほうが確実で、
       entry が1つでも読めないと取りこぼす */
    if (!hasDir) return Promise.resolve({ files: flat, name: "" });
    return walkEntries(entries).then(function (files) {
      return { files: files.length ? files : flat, name: name };
    }).catch(function () { return { files: flat, name: name }; });
  }

  function walkEntries(entries) {
    return Promise.all(entries.map(function (e) {
      if (e.isFile) {
        return new Promise(function (ok) { e.file(function (f) { ok([f]); }, function () { ok([]); }); });
      }
      if (!e.isDirectory) return Promise.resolve([]);
      var rd = e.createReader(), all = [];
      /* readEntries は一度に100件までしか返さない。空が返るまで繰り返す */
      function more() {
        return new Promise(function (ok) {
          rd.readEntries(function (batch) {
            if (!batch.length) return ok(null);
            all = all.concat(batch);
            ok(true);
          }, function () { ok(null); });
        }).then(function (again) { return again ? more() : walkEntries(all); });
      }
      return more();
    })).then(function (lists) {
      return lists.reduce(function (a, b) { return a.concat(b); }, []);
    });
  }

  /* 種類ごとに分けて、それぞれの取り込みに渡す */
  function takeDropped(files, folderName) {
    var list = Array.prototype.slice.call(files || []);
    if (!list.length) return;
    if (!curEx) {
      /* フォルダが無いなら、落としたものを抱えたまま新規作成を開く。
         作り終えたらそのまま取り込む。落とし直させない */
      toast("入れる" + LL() + "を決めてください");
      newExDialog(null, { name: folderName || "", then: function () { takeDropped(list); } });
      return;
    }
    var pics = [], vids = [], auds = [], docs = [];
    list.forEach(function (f) {
      var m = (f.type || "").toLowerCase();
      var ex = (f.name || "").split(".").pop().toLowerCase();
      if (m.indexOf("image/") === 0 || ["jpg","jpeg","png","gif","webp","heic","heif","avif"].indexOf(ex) >= 0) pics.push(f);
      else if (m.indexOf("video/") === 0 || ["mp4","mov","m4v","webm"].indexOf(ex) >= 0) vids.push(f);
      else if (m.indexOf("audio/") === 0 || ["m4a","mp3","wav","aac","aiff"].indexOf(ex) >= 0) auds.push(f);
      else docs.push(f);
    });
    if (pics.length) addPhotos(pics);
    if (vids.length) importMedia(vids, "video");
    if (auds.length) importMedia(auds, "audio");
    if (docs.length) importDocs(docs);
  }

  function wireDrop() {
    var veil = null, deep = 0;

    function show() {
      if (veil) return;
      veil = document.createElement("div");
      veil.className = "dropveil";
      veil.innerHTML = '<div class="dropbox"><b>ここに落とす</b>'
        + "<span>写真・動画・音声・書類。種類はこちらで見分けます</span></div>";
      document.body.appendChild(veil);
    }
    function hide() {
      deep = 0;
      if (veil) { try { veil.remove(); } catch (e) {} veil = null; }
    }

    /* 子要素をまたぐたびに enter と leave が交互に出るので、
       深さを数えて、本当に外へ出たときだけ消す */
    window.addEventListener("dragenter", function (e) {
      if (!isFileDrag(e)) return;
      e.preventDefault(); deep++; show();
    });
    window.addEventListener("dragover", function (e) {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      try { e.dataTransfer.dropEffect = "copy"; } catch (x) {}
    });
    window.addEventListener("dragleave", function (e) {
      if (!isFileDrag(e)) return;
      deep--; if (deep <= 0) hide();
    });
    window.addEventListener("drop", function (e) {
      if (!isFileDrag(e)) return;
      e.preventDefault(); hide();
      readDrop(e.dataTransfer).then(function (r) { takeDropped(r.files, r.name); });
    });
  }

  /* ============================================================
     シートとダイアログ
     ============================================================ */
  /* 入力欄の自動入力を切る。切らないと Mac の Safari が
     住所や氏名を埋めようとして、キーチェーンのパスワードを聞いてくる。
     フォルダ名や場所はそういう類のものではないので、出すだけ邪魔になる */
  function noAutofill(root) {
    if (!root) return;
    Array.prototype.forEach.call(root.querySelectorAll("input, textarea"), function (e) {
      var t = (e.type || "").toLowerCase();
      if (["file", "checkbox", "radio", "range", "color"].indexOf(t) >= 0) return;
      e.setAttribute("autocomplete", "off");
      e.setAttribute("autocorrect", "off");
      e.setAttribute("data-form-type", "other");
    });
  }

  function sheet(html, cls) {
    $("panel").innerHTML = html;
    noAutofill($("panel"));
    $("scrim").className = "scrim on" + (cls ? " " + cls : "");
    document.body.style.overflow = "hidden";
  }
  /* 入力欄に触れたままシートを消すと、キーボードが引っ込むときに
     画面が半端な位置で止まることがある。先に指を離させてから閉じる */
  function dropFocus() {
    var a = document.activeElement;
    if (a && a !== document.body && a.blur) { try { a.blur(); } catch (e) {} }
  }
  function closeSheet() {
    dropFocus();
    $("scrim").className = "scrim";
    $("panel").innerHTML = "";
    document.body.style.overflow = "";
  }
  $("scrim").onclick = function (e) { if (e.target === this) closeSheet(); };

  function miniClose() { dropFocus(); $("mini").className = "mini"; $("minibox").innerHTML = ""; }
  $("mini").onclick = function (e) { if (e.target === this) miniClose(); };

  document.addEventListener("keydown", function (e) {
    if (e.key !== "Escape") return;
    /* 画面いっぱいで見ている間は、そちらが先に閉じる。
       ここで下の画面まで閉じると、戻る場所が無くなる */
    if (document.querySelector(".lens")) return;
    if ($("mini").className.indexOf("on") >= 0) { miniClose(); return; }
    if ($("scrim").className.indexOf("on") >= 0) { closeSheet(); return; }
    if (picking) pickOff();
  });

  function askText(o, done) {
    $("minibox").innerHTML = "<h4>" + esc(o.title) + "</h4>"
      + (o.body ? "<p>" + esc(o.body) + "</p>" : "")
      + '<input class="inp" id="miTxt" value="' + esc(o.value || "") + '" placeholder="' + esc(o.placeholder || "") + '">'
      + '<div class="minibtns"><button class="ghost" id="miNo">やめる</button>'
      + '<button class="cta" id="miYes">' + esc(o.ok || "決定") + "</button></div>";
    noAutofill($("minibox"));
    $("mini").className = "mini on";
    var go = function () {
      var v = $("miTxt").value.trim();
      if (!v) { $("miTxt").focus(); return; }
      miniClose(); done(v);
    };
    $("miYes").onclick = go;
    $("miNo").onclick = miniClose;
    $("miTxt").onkeydown = function (e) { if (e.key === "Enter") { e.preventDefault(); go(); } };
    setTimeout(function () { var t = $("miTxt"); if (t) t.focus(); }, 50);
  }

  function askYesNo(o, done) {
    $("minibox").innerHTML = "<h4>" + esc(o.title) + "</h4>"
      + "<p>" + esc(o.body || "") + "</p>"
      + '<div class="minibtns"><button class="ghost" id="miNo">やめる</button>'
      + '<button class="cta" id="miYes" style="background:' + (o.safe ? "var(--ink)" : "var(--rec)") + ';color:#fff">'
      + esc(o.ok || "削除する") + "</button></div>";
    noAutofill($("minibox"));
    $("mini").className = "mini on";
    $("miYes").onclick = function () { miniClose(); done(); };
    $("miNo").onclick = function () { miniClose(); if (o.cancel) o.cancel(); };
  }

  /* ============================================================
     展示会
     ============================================================ */
  /* opt: { name: 名前の下書き, then: 作り終えたあとにやること } */
  function newExDialog(ex, opt) {
    opt = opt || {};
    var e = ex || { name: opt.name || "", date: today(), venue: "", note: "", cat: "" };
    var tpl = tplChips(e.tpl || "");

    /* 上に「やめて戻る」と「これでつくる」を並べる。下まで送らなくても決められる */
    var okJa = ex ? "保存する" : "つくる";
    sheet('<div class="panel-head"><h3>' + (ex ? "この" + esc(LL(e)) + "の設定" : "新しく作る") + "</h3>"
      + '<div style="display:flex;gap:8px">'
      + '<button class="iconbtn" id="dxClose" aria-label="やめて戻る" title="やめて戻る"><svg><use href="#i-back"/></svg></button>'
      + '<button class="iconbtn ok" id="exSave" aria-label="' + okJa + '" title="' + okJa + '"><svg><use href="#i-check"/></svg></button>'
      + '</div></div>'
      + '<div class="panel-body">'
      + '<div class="field"><div class="label">テンプレート</div>'
      + '<div class="chipset" id="tplRow">' + tpl + "</div>"
      + '<div class="hintline">タップで定型入力、長押しで並べ替えや削除ができます。</div></div>'
      + '<div class="field"><label class="label" for="exName">フォルダの名前</label>'
      + '<input class="inp" id="exName" value="' + esc(e.name) + '" placeholder="">'
      + '<div class="warnline" id="exDup" hidden></div></div>'
      /* カテゴリは、作るときはテンプレートから自動で付ける。直すのは設定から */
      + (ex ? '<div class="field"><label class="label" for="exCatIn">カテゴリ</label>'
        + '<input class="inp" id="exCatIn" value="' + esc(e.cat || "") + '" placeholder="" list="catList" autocomplete="off">'
        + '<datalist id="catList">' + catOpts() + "</datalist>"
        + '<div class="chipset" id="catPast"></div>'
        + '<div class="hintline">フォルダを絞り込むための名前です</div></div>' : "")
      + '<div class="field"><label class="label" for="exDate">日付</label>'
      + '<input class="inp" id="exDate" type="date" value="' + esc(e.date || "") + '"></div>'
      + '<div class="field"><label class="label" for="exVenue">場所</label>'
      + '<input class="inp" id="exVenue" value="' + esc(e.venue || "") + '" placeholder=""></div>'
      + '<div class="field"><label class="label" for="exNote">ひとことメモ</label>'
      + '<textarea class="ta" id="exNote" placeholder="">' + esc(e.note || "") + "</textarea>"
      + '<div class="hintline">フォルダ全体についての覚え書きです</div></div>'
      + "</div>"
      + (ex ? '<div class="panel-foot"><button class="danger" id="exDel">この' + esc(LL(e)) + 'を削除</button></div>' : ""), "dialog");

    $("dxClose").onclick = closeSheet;
    var ff = $("exNote");
    if (ff) {
      if (ex) ff.dataset.touched = "1";      /* 既存の設定を開いたときは上書きしない */
      ff.oninput = function () { this.dataset.touched = "1"; };
    }
    var nn = $("exName");
    if (nn) {
      if (ex) nn.dataset.touched = "1";      /* 既存の設定を開いたときは上書きしない */
      nn.oninput = function () { this.dataset.touched = "1"; checkDup(); };
    }

    var pick = { k: e.tpl || "", form: e.form || e.hint || "", name: "" };
    /* テンプレートの名前を、そのままカテゴリにする。白紙（名前もメモも空）なら付けない */
    function tplCat(p) { return p.k && (p.name || p.form) ? p.k : ""; }
    function showTpl() {
      var nm = $("exName");
      if (nm && !nm.dataset.touched && pick.name) nm.value = fillPattern(pick.name);
      /* テンプレートの中身は、ひとことメモに入れる */
      var f = $("exNote");
      if (f && !f.dataset.touched) f.value = pick.form || "";
    }
    /* 前に使ったカテゴリを、押すだけで入れられるように並べる */
    function showCats() {
      var box = $("catPast"); if (!box) return;
      var list = allCats();
      if (!list.length) { box.innerHTML = ""; return; }
      box.innerHTML = list.map(function (c) {
        return '<button class="tag" data-cat="' + esc(c) + '">' + esc(c) + "</button>";
      }).join("");
      Array.prototype.forEach.call(box.querySelectorAll("[data-cat]"), function (b) {
        b.onclick = function () {
          var inp = $("exCatIn");
          if (inp) { inp.value = b.getAttribute("data-cat"); inp.focus(); }
        };
      });
    }
    /* 同じ名前があることを、保存を押す前に知らせる */
    function checkDup() {
      var box = $("exDup"); if (!box) return;
      var v = $("exName").value.trim();
      if (!v || !nameTaken(v, ex ? ex.id : null)) { box.hidden = true; box.innerHTML = ""; return; }
      var alt = freeName(v);
      box.hidden = false;
      box.innerHTML = "<span>同じ名前のフォルダがあります</span>"
        + '<button type="button" id="exDupFix">「' + esc(alt) + '」にする</button>';
      $("exDupFix").onclick = function () {
        var n = $("exName");
        n.value = alt; n.dataset.touched = "1";
        checkDup();
      };
    }

    showTpl(); showCats(); checkDup();
    function redraw() {
      var row = $("tplRow");
      row.innerHTML = tplChips(pick.k);
      row.classList.toggle("editing", tplEditMode);
      wireTpl();
    }
    function wireTpl() { wireTplRow($("tplRow"), onPick, redraw); }
    function onPick(t) {
      pick = { k: t.k, form: t.form || "", name: t.name || "" };
      Array.prototype.forEach.call($("tplRow").querySelectorAll("[data-tid]"), function (x) {
        x.setAttribute("aria-pressed", String(x.getAttribute("data-tid") === t.id));
      });
      showTpl(); checkDup();
    }
    wireTpl();

    $("exSave").onclick = function () {
      var name = $("exName").value.trim();
      if (!name) { toast("名前を入れてください。", true); $("exName").focus(); return; }
      if (nameTaken(name, ex ? ex.id : null)) {
        toast("「" + name + "」はもうあります。別の名前にしてください。", true);
        $("exName").focus(); $("exName").select();
        return;
      }
      var rec = {
        id: ex ? ex.id : uid(),
        name: name, date: $("exDate").value || today(),
        venue: $("exVenue").value.trim(), note: $("exNote").value.trim(),
        cat: ex ? ($("exCatIn") ? $("exCatIn").value.trim() : (ex.cat || "")) : tplCat(pick),
        tpl: pick.k, form: "",
        createdAt: ex ? (ex.createdAt || Date.now()) : Date.now()
      };
      DB.put("exhibitions", rec).then(function () {
        if (ex) {
          for (var i = 0; i < exs.length; i++) if (exs[i].id === rec.id) exs[i] = rec;
        } else {
          exs.unshift(rec);
        }
        exs.sort(function (a, b) { return String(b.date || "").localeCompare(String(a.date || "")); });
        closeSheet();
        /* 作ったらそのまま中に入る。中身を入れ始められるように */
        return ex ? loadItems().then(paint) : openFolder(rec.id);
      }).then(function () {
        toast(ex ? "保存しました" : "つくりました");
        /* 落としたものを抱えて来ているなら、ここで取り込む */
        if (!ex && typeof opt.then === "function") opt.then(rec);
      }).catch(function (er) { toast(why(er), true); });
    };

    var del = $("exDel");
    if (del) del.onclick = function () {
      askYesNo({
        title: "「" + e.name + "」を削除",
        body: "この" + LL(e) + "と、その中の写真・録音・メモをすべて消します。取り消せません。",
        ok: "すべて削除する"
      }, function () {
        var kill = [];
        items.forEach(function (it) {
          kill.push(["items", it.id]);
          if (it.blobId) kill.push(["blobs", it.blobId]);
          if (it.thumbId) kill.push(["blobs", it.thumbId]);
        });
        kill.push(["exhibitions", e.id]);
        DB.delMany(kill).then(function () {
          exs = exs.filter(function (x) { return x.id !== e.id; });
          curEx = null; remember("ex", "");
          closeSheet();
          return goShelf();
        }).then(function () {
          toast("削除しました");
        }).catch(function (er) { toast(why(er), true); });
      });
    };
    setTimeout(function () { var n = $("exName"); if (n) n.focus(); }, 60);
  }

  /* 同じ名前のフォルダは作らせない。あとで見分けがつかなくなるため */
  function nameTaken(name, exceptId) {
    var k = String(name || "").trim().toLowerCase();
    for (var i = 0; i < exs.length; i++) {
      if (exs[i].id === exceptId) continue;
      if (String(exs[i].name || "").trim().toLowerCase() === k) return true;
    }
    return false;
  }
  /* テンプレートが入れる名前が重なっていたら、うしろに数字を足す */
  function freeName(base) {
    if (!base || !nameTaken(base, null)) return base;
    for (var n = 2; n < 200; n++) {
      var t = base + "_" + n;
      if (!nameTaken(t, null)) return t;
    }
    return base;
  }

  /* テンプレートのチップを組み立てる */
  var tplEditMode = false;   /* 長押しで入る、並べ替え・削除のモード */

  function tplChips(curK) {
    var h = allTemplates().map(function (t, i) {
      return '<button class="tag tpl" data-tpl="' + i + '" data-tid="' + esc(t.id) + '" aria-pressed="' + (curK === t.k) + '">'
        + '<span class="tplk">' + esc(t.k) + "</span>"
        + '<span class="tplx" data-kill="' + esc(t.id) + '" aria-hidden="true">×</span></button>';
    }).join("");

    if (tplEditMode) {
      TEMPLATES.concat(userTpl).forEach(function (t) {
        if (tplHidden.indexOf(t.id) < 0) return;
        h += '<button class="tag gone" data-back="' + esc(t.id) + '">' + esc(t.k) + " を戻す</button>";
      });
      h += '<button class="tag done" id="tplDone">完了</button>';
    } else {
      h += '<button class="tag add" id="tplNew">＋ 自分で作る</button>';
    }
    return h;
  }

  /* iPhoneのホーム画面と同じ手つき。長押しでゆれはじめ、そのまま動かせる */
  function wireTplRow(row, onPick, redraw) {
    if (!row) return;
    /* 描き直すたびに中身は入れ替わるので、行そのものへの登録は一度だけ */
    row._pick = onPick;
    row._redraw = redraw;

    wireTplButtons(row);
    if (row._wired) return;
    row._wired = true;

    var timer = null, drag = null, x0 = 0, y0 = 0, moved = false, justEntered = false;
    /* 動かしている間は対象が行そのものに移るので、押したものを覚えておく */
    var pressedId = "";

    function stopTimer() { if (timer) { clearTimeout(timer); timer = null; } }
    function again() { if (row._redraw) row._redraw(); }

    function enterEdit() {
      if (tplEditMode) return;
      tplEditMode = true;
      if (navigator.vibrate) { try { navigator.vibrate(12); } catch (e) {} }
      again();
    }

    /* いまの並びをそのまま覚える */
    function commit() {
      var ids = Array.prototype.map.call(row.querySelectorAll("[data-tid]"), function (n) {
        return n.getAttribute("data-tid");
      });
      if (!ids.length) return Promise.resolve();
      tplOrder = ids;
      return saveTplPref();
    }

    function beginDrag(chip, ev) {
      drag = chip;
      chip.classList.add("dragging");
      chip.style.pointerEvents = "none";
      try { row.setPointerCapture(ev.pointerId); } catch (e) {}
    }
    function endDrag() {
      if (!drag) return;
      drag.classList.remove("dragging");
      drag.style.pointerEvents = "";
      drag = null;
      commit();
    }

    row.addEventListener("pointerdown", function (ev) {
      var chip = ev.target.closest("[data-tid]");
      if (!chip) return;
      if (ev.target.closest("[data-kill]")) return;
      moved = false; justEntered = false;
      pressedId = chip.getAttribute("data-tid");
      x0 = ev.clientX; y0 = ev.clientY;
      if (tplEditMode) { beginDrag(chip, ev); return; }
      stopTimer();
      var id = chip.getAttribute("data-tid"), pid = ev.pointerId;
      timer = setTimeout(function () {
        timer = null;
        justEntered = true;
        enterEdit();
        var back = row.querySelector('[data-tid="' + id + '"]');
        if (back) beginDrag(back, { pointerId: pid });
      }, 430);
    });

    row.addEventListener("pointermove", function (ev) {
      if (Math.abs(ev.clientX - x0) > 8 || Math.abs(ev.clientY - y0) > 8) {
        moved = true;
        stopTimer();
      }
      if (!drag) return;
      ev.preventDefault();
      var over = document.elementFromPoint(ev.clientX, ev.clientY);
      var target = over && over.closest ? over.closest("[data-tid]") : null;
      if (!target || target === drag || target.parentNode !== row) return;
      var after = target.compareDocumentPosition(drag) & Node.DOCUMENT_POSITION_FOLLOWING;
      row.insertBefore(drag, after ? target : target.nextSibling);
    });

    row.addEventListener("pointerup", function (ev) {
      stopTimer();
      if (drag) endDrag();
      if (moved || justEntered) { justEntered = false; return; }
      if (!pressedId) return;
      var t = tplById(pressedId);
      pressedId = "";
      if (!t) return;
      /* ゆれているあいだは中身を直す。そうでなければ選ぶ */
      if (tplEditMode) templateDialog(again, t);
      else if (row._pick) row._pick(t);
    });

    row.addEventListener("pointercancel", function () { stopTimer(); endDrag(); });
  }

  /* 行の中のボタン。描き直すたびに付け直す */
  function wireTplButtons(row) {
    function again() { if (row._redraw) row._redraw(); }

    Array.prototype.forEach.call(row.querySelectorAll("[data-kill]"), function (b) {
      b.onclick = function (ev) {
        ev.stopPropagation();
        var id = b.getAttribute("data-kill");
        var t = tplById(id);
        if (!t) return;
        /* 最初から入っているものは隠すだけなので戻せる */
        if (isBuiltIn(t)) {
          if (tplHidden.indexOf(id) < 0) tplHidden.push(id);
          saveTplPref().then(again);
        } else {
          DB.del("templates", id).then(function () {
            userTpl = userTpl.filter(function (x) { return x.id !== id; });
            tplOrder = tplOrder.filter(function (x) { return x !== id; });
            return saveTplPref();
          }).then(again).catch(function (e) { toast(why(e), true); });
        }
      };
    });

    Array.prototype.forEach.call(row.querySelectorAll("[data-back]"), function (b) {
      b.onclick = function () {
        var id = b.getAttribute("data-back");
        tplHidden = tplHidden.filter(function (x) { return x !== id; });
        saveTplPref().then(again);
      };
    });

    var dn = row.querySelector("#tplDone");
    if (dn) dn.onclick = function () { tplEditMode = false; again(); };

    var mk = row.querySelector("#tplNew");
    if (mk) mk.onclick = function () {
      templateDialog(function (rec) {
        if (rec && row._pick) row._pick(rec);
        again();
      });
    };
  }

  /* カテゴリの候補（入力欄の下に出る） */
  function catOpts() {
    return allCats().map(function (c) { return '<option value="' + esc(c) + '">'; }).join("");
  }

  /* テンプレートを自分で作る／消す */
  /* base を渡すと、その中身から始める（直すとき・最初から入っているものを写すとき） */
  function templateDialog(done, base) {
    var editing = base && !isBuiltIn(base) ? base : null;

    $("minibox").innerHTML = "<h4>" + (editing ? "テンプレートを直す" : "テンプレートを作る") + "</h4>"
      + "<p>フォルダを作るときに、名前とメモが入った状態で始まります。"
      + (base && isBuiltIn(base) ? "最初から入っているものは直せないので、写して作ります。" : "") + "</p>"

      + '<div class="field"><label class="label" for="tpK">テンプレート名</label>'
      + '<input class="inp" id="tpK" value="' + esc(base ? base.k : "") + '" placeholder=""></div>'

      + '<div class="field"><label class="label" for="tpN">フォルダ名の初期値</label>'
      + '<input class="inp" id="tpN" value="' + esc(base ? (base.name || "") : "") + '" placeholder="">'
      + '<div class="hintline">名前の欄に最初から入る文字です。<code>「日付」</code> と書くと、作った日の日付に変わります</div></div>'

      + '<div class="field"><label class="label" for="tpH">メモ</label>'
      + '<textarea class="ta" id="tpH" style="min-height:76px" placeholder="">'
      + esc(base ? (base.form || "") : "") + "</textarea>"
      + "</div>"

      + '<div class="field"><div class="label">こうなります</div>'
      + '<div class="tplpv" id="tpPv"></div></div>'

      + '<div class="minibtns"><button class="ghost" id="tpNo">やめる</button>'
      + '<button class="cta" id="tpYes">' + (editing ? "保存する" : "登録する") + "</button></div>";
    noAutofill($("minibox"));
    $("mini").className = "mini on";

    function preview() {
      var n = $("tpN").value.trim(), F = $("tpH").value;
      $("tpPv").innerHTML = '<div class="pvrow"><span>名前</span><b>'
        + (n ? esc(fillPattern(n)) : '<i class="pvnone">空のまま</i>') + "</b></div>"
        + '<div class="pvrow"><span>メモ</span><b>'
        + (F.trim() ? '<span class="pvform">' + esc(F) + "</span>" : '<i class="pvnone">空のまま</i>') + "</b></div>";
    }
    preview();
    ["tpN", "tpH"].forEach(function (id) { $(id).oninput = preview; });

    $("tpNo").onclick = miniClose;
    $("tpYes").onclick = function () {
      var k = $("tpK").value.trim();
      if (!k) { toast("テンプレート名を入れてください。", true); $("tpK").focus(); return; }
      var rec = {
        id: editing ? editing.id : uid(), k: k,
        name: $("tpN").value.trim(),
        form: $("tpH").value.replace(/\s+$/, ""),
        createdAt: editing ? (editing.createdAt || Date.now()) : Date.now()
      };
      DB.put("templates", rec).then(function () {
        if (editing) {
          for (var i = 0; i < userTpl.length; i++) if (userTpl[i].id === rec.id) userTpl[i] = rec;
        } else {
          userTpl.push(rec);
          /* 写したもとは隠して、同じ場所に置く */
          if (base && isBuiltIn(base)) {
            var seat = tplOrder.indexOf(base.id);
            if (seat < 0) {
              tplOrder = allTemplates().map(function (t) { return t.id; });
              seat = tplOrder.indexOf(base.id);
            }
            if (seat >= 0) tplOrder.splice(seat, 1, rec.id); else tplOrder.push(rec.id);
            if (tplHidden.indexOf(base.id) < 0) tplHidden.push(base.id);
            return saveTplPref().then(function () { return rec; });
          }
        }
        return rec;
      }).then(function () {
        miniClose();
        toast("「" + k + "」を" + (editing ? "保存しました" : "登録しました"));
        if (done) done(rec);
      }).catch(function (e) { toast(why(e), true); });
    };
    setTimeout(function () { var t = $("tpK"); if (t) t.focus(); }, 60);
  }

  /* ============================================================
     タグの一覧と整理
     ============================================================ */
  var TAGMAX = 12;

  /* いまの画面で使えるタグと、その件数 */
  function tagCounts(scope) {
    var src, c = {};
    if (scope === "folder") src = items;
    else src = (browseAll || []).filter(function (it) {
      var e = exById(it.exId);
      if (!e) return false;
      var cat = (e.cat || "").trim();
      if (curCat === "none") return !cat;
      if (curCat === "all") return true;
      return cat === curCat;
    });
    src.forEach(function (it) {
      (it.tags || []).forEach(function (t) { c[t] = (c[t] || 0) + 1; });
    });
    return c;
  }

  /* タグが増えてきたとき用。探す・付け替える・消す */
  function tagSheet(scope) {
    var c = tagCounts(scope);
    var q = "", byCount = true;

    sheet('<div class="browse-head">'
      + '<div style="display:flex;gap:8px;align-items:center">'
      + '<div class="seekfield" style="flex:1"><svg><use href="#i-search"/></svg>'
      + '<input id="tqIn" type="search" placeholder="タグを探す" autocomplete="off"></div>'
      + '<button class="iconbtn" id="tqClose" aria-label="閉じる"><svg><use href="#i-x"/></svg></button>'
      + "</div>"
      + '<div class="hashrow"><button class="hash" id="tqOrder" aria-pressed="true">多い順</button>'
      + '<span class="hashlabel" id="tqCount"></span></div>'
      + "</div>"
      + '<div class="browse-body" id="tqBody"></div>', "browse");

    $("tqClose").onclick = closeSheet;
    $("tqIn").oninput = function () { q = this.value.trim().toLowerCase(); render(); };
    $("tqOrder").onclick = function () {
      byCount = !byCount;
      this.textContent = byCount ? "多い順" : "名前順";
      this.setAttribute("aria-pressed", String(byCount));
      render();
    };

    function render() {
      var keys = Object.keys(c).filter(function (t) {
        return !q || t.toLowerCase().indexOf(q) >= 0;
      });
      keys.sort(byCount
        ? function (a, b) { return c[b] - c[a] || a.localeCompare(b, "ja"); }
        : function (a, b) { return a.localeCompare(b, "ja"); });

      $("tqCount").textContent = keys.length + " / " + Object.keys(c).length + " 件";

      if (!keys.length) {
        $("tqBody").innerHTML = '<div class="bnone">'
          + (Object.keys(c).length ? "見つかりませんでした" : "まだタグがありません") + "</div>";
        return;
      }
      $("tqBody").innerHTML = '<div class="taglist">' + keys.map(function (t) {
        return '<div class="tagrow">'
          + '<button class="tagpick" data-pick="' + esc(t) + '">#' + esc(t)
          + '<span class="n">' + c[t] + "</span></button>"
          + '<button class="tagedit" data-edit="' + esc(t) + '" aria-label="' + esc(t) + 'を付け替える／消す">…</button>'
          + "</div>";
      }).join("") + "</div>";

      Array.prototype.forEach.call($("tqBody").querySelectorAll("[data-pick]"), function (b) {
        b.onclick = function () {
          var t = b.getAttribute("data-pick");
          closeSheet();
          if (scope === "folder") { curTag = t; paintRail(); paintStage(); }
          else { shelfTag = t; paintStage(); }
        };
      });
      Array.prototype.forEach.call($("tqBody").querySelectorAll("[data-edit]"), function (b) {
        b.onclick = function () { editTag(b.getAttribute("data-edit"), scope); };
      });
    }
    render();
    setTimeout(function () { var e = $("tqIn"); if (e) e.focus(); }, 80);
  }

  /* タグの名前を変える／消す。すべてのフォルダにまとめて効く */
  function editTag(t, scope) {
    $("minibox").innerHTML = "<h4>#" + esc(t) + "</h4>"
      + "<p>すべてのフォルダのこのタグが、まとめて変わります。写真そのものは消えません。</p>"
      + '<input class="inp" id="etIn" value="' + esc(t) + '">'
      + '<div class="minibtns"><button class="danger" id="etDel">このタグを消す</button>'
      + '<button class="cta" id="etOk">名前を変える</button></div>';
    noAutofill($("minibox"));
    $("mini").className = "mini on";

    $("etOk").onclick = function () {
      var to = $("etIn").value.trim();
      if (!to || to === t) { miniClose(); return; }
      miniClose();
      applyTag(t, to, scope, "「#" + to + "」にしました");
    };
    $("etDel").onclick = function () {
      miniClose();
      askYesNo({
        title: "#" + t + " を消す",
        body: "すべてのフォルダからこのタグを外します。写真とメモは残ります。",
        ok: "タグを外す"
      }, function () { applyTag(t, "", scope, "「#" + t + "」を外しました"); });
    };
    setTimeout(function () { var e = $("etIn"); if (e) { e.focus(); e.select(); } }, 60);
  }

  function applyTag(from, to, scope, msg) {
    progress(8);
    DB.all("items").then(function (all) {
      var jobs = [];
      all.forEach(function (it) {
        var tg = (it.tags || []).slice();
        var i = tg.indexOf(from);
        if (i < 0) return;
        if (to) { if (tg.indexOf(to) >= 0) tg.splice(i, 1); else tg[i] = to; }
        else tg.splice(i, 1);
        it.tags = tg;
        jobs.push(DB.put("items", it));
      });
      return Promise.all(jobs);
    }).then(function () {
      return DB.all("items");
    }).then(function (all) {
      browseAll = all;
      if (shelfTag === from) shelfTag = to || "";
      if (curTag === from) curTag = to || "all";
      progress(100);
      closeSheet();
      return (screen === "folder" ? loadItems() : Promise.resolve());
    }).then(function () {
      paint();
      toast(msg);
      if (scope) tagSheet(scope);
    }).catch(function (e) { progress(100); toast(why(e), true); });
  }

  /* ============================================================
     カテゴリ（フォルダを入れておく棚）
     ============================================================ */
  function askCat(ex) {
    var e = ex || exById(curEx);
    if (!e) return;
    var list = allCats();
    $("minibox").innerHTML = "<h4>カテゴリを選ぶ</h4>"
      + "<p>フォルダを絞り込むための名前です。</p>"
      + (list.length ? '<div class="chipset" id="ctPast">' + list.map(function (c) {
          return '<button class="tag" data-cat="' + esc(c) + '" aria-pressed="' + (c === (e.cat || "")) + '">' + esc(c) + "</button>";
        }).join("") + "</div>" : "")
      + '<div class="field"><label class="label" for="ctIn">新しく作る／書き換える</label>'
      + '<input class="inp" id="ctIn" value="' + esc(e.cat || "") + '" placeholder="" autocomplete="off"></div>'
      + '<div class="minibtns"><button class="ghost" id="ctNo">やめる</button>'
      + '<button class="cta" id="ctYes">決める</button></div>';
    noAutofill($("minibox"));
    $("mini").className = "mini on";

    var box = $("ctPast");
    if (box) Array.prototype.forEach.call(box.querySelectorAll("[data-cat]"), function (b) {
      b.onclick = function () { $("ctIn").value = b.getAttribute("data-cat"); $("ctIn").focus(); };
    });
    $("ctNo").onclick = miniClose;
    $("ctYes").onclick = function () {
      e.cat = $("ctIn").value.trim();
      DB.put("exhibitions", e).then(function () {
        miniClose(); paintEx();
        toast(e.cat ? "「" + e.cat + "」に入れました" : "カテゴリを外しました");
      }).catch(function (er) { toast(why(er), true); });
    };
    setTimeout(function () { var i = $("ctIn"); if (i) i.focus(); }, 60);
  }

  /* ============================================================
     写真の追加
     ============================================================ */
  /* 画像を読む。createImageBitmap が無い／失敗する端末のために
     <img> 経由の道も用意しておく */
  function decode(src) {
    if (typeof createImageBitmap === "function") {
      return createImageBitmap(src, { imageOrientation: "from-image" })
        .catch(function () { return createImageBitmap(src); })
        .catch(function () { return viaImg(src); });
    }
    return viaImg(src);
  }
  function viaImg(src) {
    return new Promise(function (res, rej) {
      var url;
      try { url = URL.createObjectURL(src); }
      catch (e) { rej(new Error("この画像を読み込めませんでした。")); return; }
      var im = new Image();
      im.onload = function () {
        res({ width: im.naturalWidth, height: im.naturalHeight, el: im, url: url });
      };
      im.onerror = function () {
        try { URL.revokeObjectURL(url); } catch (e) {}
        rej(new Error("この画像の形式に対応していません。HEICのままPCへ送った写真などは、JPEGに変換してからお試しください。"));
      };
      im.src = url;
    });
  }

  function shrink(file, maxEdge, quality) {
    return decode(file).then(function (bmp) {
      var iw = bmp.width, ih = bmp.height;
      if (!iw || !ih) throw new Error("画像の大きさを読み取れませんでした。");
      var scale = Math.min(1, maxEdge / Math.max(iw, ih));
      var w = Math.max(1, Math.round(iw * scale));
      var h = Math.max(1, Math.round(ih * scale));
      var c = document.createElement("canvas");
      c.width = w; c.height = h;
      var ctx = c.getContext("2d");
      if (!ctx) throw new Error("この端末では画像を処理できませんでした。");
      ctx.drawImage(bmp.el || bmp, 0, 0, w, h);
      if (bmp.close) bmp.close();
      if (bmp.url) { try { URL.revokeObjectURL(bmp.url); } catch (e) {} }
      return new Promise(function (res, rej) {
        try {
          c.toBlob(function (b) {
            if (b) res({ blob: b, w: w, h: h });
            else rej(new Error("画像をJPEGに変換できませんでした。"));
          }, "image/jpeg", quality);
        } catch (e) { rej(e); }
      });
    });
  }

  /* ============================================================
     EXIF（撮影時刻と位置）
     ============================================================
     JPEGの先頭にある小さな覚え書きを読むだけ。
     ファイル全体ではなく、頭の128KBしか触らないので速い。
     AIは使っていない。時刻と位置は事実なので、間違えようがない */
  function exifOf(file) {
    return new Promise(function (res) {
      if (!file || !/jpe?g/i.test(file.type || file.name || "")) { res(null); return; }
      var head = file.slice(0, 131072);
      var fr = new FileReader();
      fr.onerror = function () { res(null); };
      fr.onload = function () {
        try { res(readExif(new DataView(fr.result))); }
        catch (e) { res(null); }
      };
      fr.readAsArrayBuffer(head);
    });
  }

  function readExif(v) {
    if (v.byteLength < 8 || v.getUint16(0) !== 0xFFD8) return null;
    var p = 2;
    while (p + 4 < v.byteLength) {
      if (v.getUint8(p) !== 0xFF) break;
      var mark = v.getUint8(p + 1), len = v.getUint16(p + 2);
      if (mark === 0xE1) {
        if (v.getUint32(p + 4) !== 0x45786966) break;   /* "Exif" */
        return readTiff(v, p + 10);
      }
      if (mark === 0xDA) break;                          /* 画像本体に入った */
      p += 2 + len;
    }
    return null;
  }

  function readTiff(v, t) {
    var le = v.getUint16(t) === 0x4949;                  /* バイトの並び */
    var u16 = function (o) { return v.getUint16(o, le); };
    var u32 = function (o) { return v.getUint32(o, le); };
    if (u16(t + 2) !== 42) return null;

    var out = { when: null, lat: null, lon: null };
    var ifd0 = t + u32(t + 4);
    var exifOff = 0, gpsOff = 0;

    function walk(dir, onTag) {
      if (dir + 2 > v.byteLength) return;
      var n = u16(dir);
      for (var i = 0; i < n; i++) {
        var e = dir + 2 + i * 12;
        if (e + 12 > v.byteLength) return;
        onTag(u16(e), u16(e + 2), u32(e + 4), e + 8);
      }
    }
    function str(count, valOff, raw) {
      var off = count > 4 ? t + u32(raw) : raw;
      var sOut = "";
      for (var i = 0; i < count && off + i < v.byteLength; i++) {
        var c = v.getUint8(off + i);
        if (!c) break;
        sOut += String.fromCharCode(c);
      }
      return sOut;
    }
    function rat3(raw) {
      var off = t + u32(raw), a = [];
      for (var i = 0; i < 3; i++) {
        var d = u32(off + i * 8), q = u32(off + i * 8 + 4);
        a.push(q ? d / q : 0);
      }
      return a[0] + a[1] / 60 + a[2] / 3600;
    }

    walk(ifd0, function (tag, type, count, raw) {
      if (tag === 0x8769) exifOff = t + u32(raw);
      else if (tag === 0x8825) gpsOff = t + u32(raw);
      else if (tag === 0x0132 && !out.when) out.when = str(count, raw, raw);
    });
    if (exifOff) walk(exifOff, function (tag, type, count, raw) {
      if (tag === 0x9003 || tag === 0x9004) out.when = str(count, raw, raw) || out.when;
    });
    if (gpsOff) {
      var ns = "N", ew = "E";
      walk(gpsOff, function (tag, type, count, raw) {
        if (tag === 0x0001) ns = str(2, raw, raw);
        else if (tag === 0x0002) out.lat = rat3(raw);
        else if (tag === 0x0003) ew = str(2, raw, raw);
        else if (tag === 0x0004) out.lon = rat3(raw);
      });
      if (out.lat != null && ns === "S") out.lat = -out.lat;
      if (out.lon != null && ew === "W") out.lon = -out.lon;
    }

    /* "2026:09:24 14:10:33" の形で入っている */
    if (out.when) {
      var m = out.when.match(/^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
      out.when = m
        ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime()
        : null;
    }
    if (!out.when && out.lat == null) return null;
    return out;
  }

  /* 2点の距離をメートルで。地球を丸い球として扱う程度で十分 */
  function metersBetween(a, b) {
    if (a.lat == null || b.lat == null) return 0;
    var R = 6371000, r = Math.PI / 180;
    var dla = (b.lat - a.lat) * r, dlo = (b.lon - a.lon) * r;
    var h = Math.sin(dla / 2) * Math.sin(dla / 2)
      + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dlo / 2) * Math.sin(dlo / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  /* 時刻と場所でひとかたまりにする。
     2時間以上あいたら別、500m以上離れたら別 */
  var GAP_MS = 2 * 60 * 60 * 1000, GAP_M = 500;
  function clump(rows) {
    var withWhen = rows.filter(function (r) { return r.ex && r.ex.when; });
    if (withWhen.length < 2) return null;
    withWhen.sort(function (a, b) { return a.ex.when - b.ex.when; });
    var groups = [], cur = [withWhen[0]];
    for (var i = 1; i < withWhen.length; i++) {
      var prev = withWhen[i - 1].ex, now = withWhen[i].ex;
      var far = (now.lat != null && prev.lat != null) && metersBetween(prev, now) > GAP_M;
      if (now.when - prev.when > GAP_MS || far) { groups.push(cur); cur = []; }
      cur.push(withWhen[i]);
    }
    groups.push(cur);
    var loose = rows.filter(function (r) { return !(r.ex && r.ex.when); });
    return { groups: groups, loose: loose };
  }

  /* ============================================================
     写真の大きさ
     ============================================================
     元のファイルは持たず、必ず縮めてから保存する。
     iPhoneの写真は 4032×3024・3〜5MB あるので、そのまま溜めると端末が持たない */
  var SIZES = [
    { k: "full",  name: "高画質", edge: 2048, q: 0.86, note: "長辺2048px" },
    { k: "mid",   name: "標準",   edge: 1600, q: 0.82, note: "長辺1600px" },
    { k: "small", name: "軽め",   edge: 1280, q: 0.78, note: "長辺1280px" }
  ];
  function sizeSpec(k) {
    for (var i = 0; i < SIZES.length; i++) if (SIZES[i].k === k) return SIZES[i];
    return SIZES[0];
  }
  /* 既定の大きさ。アプリ内カメラはこれをそのまま使い、いちいち聞かない */
  function photoSize() { return sizeSpec(recall("psize") || "full"); }
  /* 取り込むとき、毎回きくかどうか */
  function asksSize() { return recall("pask") !== "0"; }

  /* 1枚を大小2つのJPEGにして保存する。取り込みとアプリ内カメラで共用 */
  function savePhoto(src, exAt, tAt, nudge, spec) {
    var sp = spec || photoSize();
    return Promise.all([shrink(src, sp.edge, sp.q), shrink(src, 400, 0.72)]).then(function (r) {
      var full = r[0], thumb = r[1];
      var bid = uid(), tid = uid();
      var rec = {
        id: uid(), exId: exAt, kind: "photo",
        blobId: bid, thumbId: tid, mime: "image/jpeg",
        memo: "", tags: tAt.slice(), fav: false,
        w: full.w, h: full.h, bytes: full.blob.size + thumb.blob.size,
        createdAt: Date.now() + (nudge || 0)
      };
      return DB.putMany([
        ["blobs", { id: bid, blob: full.blob }],
        ["blobs", { id: tid, blob: thumb.blob }],
        ["items", rec]
      ]).then(function () {
        if (exAt === curEx) items.push(rec);
        if (browseAll) browseAll.push(rec);
        return rec;
      });
    });
  }

  function addPhotos(files) {
    if (!curEx) { toast("先に" + LL() + "をつくってください。", true); newExDialog(); return; }
    var list = Array.prototype.slice.call(files || []);
    if (!list.length) return;
    /* 毎回きく設定なら、先に大きさを選ばせてから取り込む */
    if (asksSize()) { sizeAsk(list.length, function (sp) { afterSize(list, sp); }); return; }
    afterSize(list, photoSize());
  }

  /* 大きさが決まったら、撮った時刻と場所でかたまりを探す。
     2つ以上に分かれたときだけ、分けるか聞く */
  function afterSize(list, spec) {
    if (list.length < 3 || recall("nosplit") === "1") { runPhotos(list, spec); return; }
    toast("撮った時刻を見ています…");
    var jobs = list.map(function (f) {
      return exifOf(f).then(function (ex) { return { file: f, ex: ex }; });
    });
    Promise.all(jobs).then(function (rows) {
      var c = clump(rows);
      if (!c || c.groups.length < 2) { runPhotos(list, spec); return; }
      splitAsk(c, spec, list);
    }, function () { runPhotos(list, spec); });
  }

  function whenLabel(g) {
    var a = new Date(g[0].ex.when), b = new Date(g[g.length - 1].ex.when);
    var d = (a.getMonth() + 1) + "/" + a.getDate();
    var t1 = pad2(a.getHours()) + ":" + pad2(a.getMinutes());
    var t2 = pad2(b.getHours()) + ":" + pad2(b.getMinutes());
    return d + " " + t1 + (t1 === t2 ? "" : "〜" + t2);
  }
  function placeLabel(g) {
    for (var i = 0; i < g.length; i++) if (g[i].ex.lat != null) {
      return g[i].ex.lat.toFixed(3) + ", " + g[i].ex.lon.toFixed(3);
    }
    return "";
  }

  /* かたまりが見つかったとき。分けるか、1つにまとめるかを選ばせる */
  function splitAsk(c, spec, all) {
    var gs = c.groups;
    $("minibox").innerHTML = "<h4>" + gs.length + " つのまとまりに分かれています</h4>"
      + "<p>撮った時刻と場所で見ると、別の場面が混ざっているようです。分けて入れることもできます。</p>"
      + '<div class="clumps">'
      + gs.map(function (g, i) {
          var pl = placeLabel(g);
          return '<div class="clump"><b>' + esc(whenLabel(g)) + "</b>"
            + "<span>" + g.length + " 枚" + (pl ? " ・ " + esc(pl) : "") + "</span></div>";
        }).join("")
      + (c.loose.length ? '<div class="clump"><b>時刻が分からないもの</b><span>' + c.loose.length + " 枚</span></div>" : "")
      + "</div>"
      + '<label class="sizeask"><input type="checkbox" id="spNo"> 次からきかない</label>'
      + '<div class="minibtns"><button class="ghost" id="spOne">1つにまとめる</button>'
      + '<button class="cta" id="spSplit">' + gs.length + " つに分ける</button></div>";
    noAutofill($("minibox"));
    $("mini").className = "mini on";

    function remember0() { if ($("spNo").checked) remember("nosplit", "1"); }
    $("spOne").onclick = function () { remember0(); miniClose(); runPhotos(all, spec); };
    $("spSplit").onclick = function () {
      remember0(); miniClose();
      splitInto(gs, c.loose, spec);
    };
  }

  /* かたまりごとに新しいフォルダを作って、順に入れていく */
  function splitInto(gs, loose, spec) {
    var base = exById(curEx), made = 0;
    var chain = Promise.resolve();
    gs.forEach(function (g, i) {
      chain = chain.then(function () {
        var a = new Date(g[0].ex.when);
        var nm = (base && base.name ? base.name : "写真") + "_" + (a.getMonth() + 1) + "-" + a.getDate()
          + "_" + pad2(a.getHours()) + pad2(a.getMinutes());
        var ex = {
          id: uid(), name: dedupeName(nm), cat: (base && base.cat) || "",
          date: a.getFullYear() + "-" + pad2(a.getMonth() + 1) + "-" + pad2(a.getDate()),
          venue: "", note: "", form: (base && base.form) || "", createdAt: Date.now() + i
        };
        return DB.put("exhibitions", ex).then(function () {
          exs.push(ex);
          made++;
          curEx = ex.id;
          return new Promise(function (done) {
            runPhotos(g.map(function (r) { return r.file; }), spec, done);
          });
        });
      });
    });
    chain.then(function () {
      if (loose && loose.length) {
        curEx = base ? base.id : curEx;
        return new Promise(function (done) {
          runPhotos(loose.map(function (r) { return r.file; }), spec, done);
        });
      }
    }).then(function () {
      curEx = base ? base.id : curEx;
      toast(made + " つのフォルダに分けました");
      goShelf();
    }).catch(function (e) { toast(why(e), true); });
  }

  /* 同じ名前が並ばないように、後ろに番号を足す */
  function dedupeName(nm) {
    var used = {};
    exs.forEach(function (e) { used[(e.name || "").trim()] = 1; });
    if (!used[nm]) return nm;
    for (var i = 2; i < 99; i++) if (!used[nm + "_" + i]) return nm + "_" + i;
    return nm + "_" + Date.now();
  }

  /* 取り込む前に1回だけきく。「毎回きかない」にすると次からは出ない */
  function sizeAsk(count, go) {
    var cur = photoSize().k;
    $("minibox").innerHTML = "<h4>" + count + " 枚の大きさ</h4>"
      + "<p>元のままだと端末の空きをそのぶん使います。あとから変えられません。</p>"
      + '<div class="sizepick" id="szPick">'
      + SIZES.map(function (x) {
          return '<button data-sz="' + x.k + '" aria-pressed="' + (x.k === cur) + '">'
            + "<b>" + esc(x.name) + "</b><span>" + esc(x.note) + "</span></button>";
        }).join("")
      + "</div>"
      + '<label class="sizeask"><input type="checkbox" id="szNo"> 次からきかない（設定でいつでも戻せます）</label>'
      + '<div class="minibtns"><button class="ghost" id="szCancel">やめる</button>'
      + '<button class="cta" id="szGo">取り込む</button></div>';
    noAutofill($("minibox"));
    $("mini").className = "mini on";

    var pick = cur;
    Array.prototype.forEach.call($("szPick").querySelectorAll("[data-sz]"), function (b) {
      b.onclick = function () {
        pick = b.getAttribute("data-sz");
        Array.prototype.forEach.call($("szPick").querySelectorAll("[data-sz]"), function (o) {
          o.setAttribute("aria-pressed", o === b);
        });
      };
    });
    $("szCancel").onclick = miniClose;
    $("szGo").onclick = function () {
      remember("psize", pick);
      if ($("szNo").checked) remember("pask", "0");
      miniClose();
      go(sizeSpec(pick));
    };
  }

  /* then は、分けて入れるときに「1つ終わった」と伝えるための合図 */
  function runPhotos(list, spec, then) {
    var exAt = curEx;
    var tAt = (curTag !== "all" && curTag !== "none") ? [curTag] : [];
    var ok = 0, failed = 0, lastErr = "", added = [];
    progress(2);
    toast(list.length + " 枚を取り込んでいます…");

    var chain = Promise.resolve();
    list.forEach(function (f, n) {
      chain = chain.then(function () {
        return savePhoto(f, exAt, tAt, n, spec).then(function (rec) { ok++; if (rec) added.push(rec.id); }, function (e) {
          failed++; lastErr = why(e);
        }).then(function () {
          progress(Math.round(((ok + failed) / list.length) * 100));
        });
      });
    });

    chain.then(function () {
      progress(100);
      items.sort(function (a, b) { return (a.createdAt || 0) - (b.createdAt || 0); });
      paint(); gauge();
      if (then) { if (failed) toast(failed + " 枚は入りませんでした。" + lastErr, true); then(); return; }
      if (failed && !ok) toast(failed + " 枚とも失敗：" + lastErr, true);
      else if (failed) toast(ok + " 枚を追加（" + failed + " 枚失敗：" + lastErr + "）", true);
      else tagPrompt(added);
    });
  }

  /* 写真の大きさの設定。アプリ内カメラはここで選んだものを黙って使う */
  function sizeSheet() {
    var cur = photoSize().k;
    sheet('<div class="panel-head"><h3>写真の大きさ</h3>'
      + '<button class="iconbtn ok" id="szClose" aria-label="完了"><svg><use href="#i-check"/></svg></button></div>'
      + '<div class="panel-body">'
      + '<div class="field"><div class="label">大きさ</div>'
      + '<div class="sizepick" id="szPick2">'
      + SIZES.map(function (x) {
          return '<button data-sz="' + x.k + '" aria-pressed="' + (x.k === cur) + '">'
            + "<b>" + esc(x.name) + "</b><span>" + esc(x.note) + "</span></button>";
        }).join("")
      + "</div>"
      + '<div class="hintline">取り込むときに、この大きさに縮めます。あとから大きくはできません。</div></div>'
      + '<div class="field"><div class="label">取り込むとき</div>'
      + '<div class="segs" id="szAsk">'
      + '<button data-ask="1" aria-pressed="' + asksSize() + '">毎回きく</button>'
      + '<button data-ask="0" aria-pressed="' + (!asksSize()) + '">きかない</button>'
      + "</div>"
      + '<div class="hintline">アプリのカメラで撮るときは、きかずに上の大きさを使います。</div></div>'
      + '<div class="field"><div class="label">時刻と場所で分ける</div>'
      + '<div class="segs" id="szSplit">'
      + '<button data-sp="1" aria-pressed="' + (recall("nosplit") !== "1") + '">きく</button>'
      + '<button data-sp="0" aria-pressed="' + (recall("nosplit") === "1") + '">きかない</button>'
      + "</div>"
      + '<div class="hintline">撮った時刻が2時間以上あいているか、場所が500m以上離れているときに、'
      + "フォルダを分けるかききます。</div></div>"
      + "</div>", "dialog");

    $("szClose").onclick = closeSheet;
    Array.prototype.forEach.call($("szPick2").querySelectorAll("[data-sz]"), function (b) {
      b.onclick = function () {
        remember("psize", b.getAttribute("data-sz"));
        Array.prototype.forEach.call($("szPick2").querySelectorAll("[data-sz]"), function (o) {
          o.setAttribute("aria-pressed", o === b);
        });
        toast(photoSize().name + "（長辺" + photoSize().edge + "px）にしました");
      };
    });
    Array.prototype.forEach.call($("szSplit").querySelectorAll("[data-sp]"), function (b) {
      b.onclick = function () {
        remember("nosplit", b.getAttribute("data-sp") === "1" ? "0" : "1");
        Array.prototype.forEach.call($("szSplit").querySelectorAll("[data-sp]"), function (o) {
          o.setAttribute("aria-pressed", o === b);
        });
      };
    });
    Array.prototype.forEach.call($("szAsk").querySelectorAll("[data-ask]"), function (b) {
      b.onclick = function () {
        remember("pask", b.getAttribute("data-ask"));
        Array.prototype.forEach.call($("szAsk").querySelectorAll("[data-ask]"), function (o) {
          o.setAttribute("aria-pressed", o === b);
        });
      };
    });
  }

  /* 入れたばかりのものに、まとめてタグを付ける */
  function tagPrompt(ids) {
    if (!ids || !ids.length) return;
    var c = tagCounts("shelf");
    var sug = Object.keys(c).sort(function (a, b) { return c[b] - c[a]; }).slice(0, 10);
    var now = (curTag !== "all" && curTag !== "none") ? curTag : "";

    $("minibox").innerHTML = "<h4>" + ids.length + " 件を追加しました</h4>"
      + "<p>まとめてタグを付けられます。あとから1件ずつ付けても構いません。</p>"
      + '<input class="inp" id="tgIn" value="' + esc(now) + '" placeholder="" autocomplete="off">'
      + (sug.length
          ? '<div class="chipset" style="margin-top:8px">' + sug.map(function (t) {
              return '<button class="tag" data-sugt="' + esc(t) + '">#' + esc(t) + "</button>";
            }).join("") + "</div>"
          : "")
      + '<div class="minibtns"><button class="ghost" id="tgNo">あとで</button>'
      + '<button class="cta" id="tgYes">付ける</button></div>';
    noAutofill($("minibox"));
    $("mini").className = "mini on";

    Array.prototype.forEach.call($("minibox").querySelectorAll("[data-sugt]"), function (b) {
      b.onclick = function () { $("tgIn").value = b.getAttribute("data-sugt"); $("tgIn").focus(); };
    });
    $("tgNo").onclick = miniClose;
    $("tgYes").onclick = function () {
      var t = $("tgIn").value.trim().replace(/^[#＃]+/, "");
      if (!t) { miniClose(); return; }
      var jobs = [];
      ids.forEach(function (id) {
        var it = itemById(id) || (browseAll || []).filter(function (x) { return x.id === id; })[0];
        if (!it) return;
        it.tags = it.tags || [];
        if (it.tags.indexOf(t) < 0) it.tags.push(t);
        jobs.push(DB.put("items", it));
      });
      Promise.all(jobs).then(function () {
        miniClose();
        paint();
        toast("#" + t + " を付けました");
      }).catch(function (e) { toast(why(e), true); });
    };
    setTimeout(function () { var e = $("tgIn"); if (e) { e.focus(); e.select(); } }, 60);
  }

  /* 種類の呼び名。あちこちで同じ判定を書かないための一本化 */
  function kindName(k) {
    return k === "photo" ? "写真" : k === "video" ? "動画"
         : k === "text" ? "メモ" : k === "file" ? "書類" : "録音";
  }
  /* 書類の見出しに出す短い記号。PDF・XLSX など */
  function fileMark(it) {
    var e = extOf(it);
    return (e || "FILE").toUpperCase().slice(0, 5);
  }
  /* 書類のタイル。一覧でも1点の画面でも同じ形 */
  function fileTile(it, big) {
    return '<div class="filetile' + (big ? " big" : "") + '">'
      + '<svg><use href="#i-doc"/></svg>'
      + '<div class="fext">' + esc(fileMark(it)) + "</div>"
      + '<div class="fname">' + esc(it.name || "名前のない書類") + "</div></div>";
  }

  /* 保存するときの拡張子。取り込んだファイルは元の名前・形式を尊重する */
  function extOf(it) {
    if (it.kind === "photo") return "jpg";
    if (it.kind === "file") {
      var fn = String(it.name || "").match(/\.([A-Za-z0-9]{1,8})$/);
      return fn ? fn[1].toLowerCase() : "dat";
    }
    var n = String(it.name || "");
    var m = n.match(/\.([A-Za-z0-9]{2,5})$/);
    if (m) return m[1].toLowerCase();
    var t = String(it.mime || "").toLowerCase();
    if (t.indexOf("quicktime") >= 0) return "mov";
    if (t.indexOf("mpeg") >= 0) return it.kind === "audio" ? "mp3" : "mpg";
    if (t.indexOf("wav") >= 0) return "wav";
    if (t.indexOf("mp4") >= 0 || t.indexOf("m4a") >= 0) return it.kind === "audio" ? "m4a" : "mp4";
    return "webm";
  }

  /* 文字だけのメモを1件作り、そのまま編集画面を開く */
  function addTextMemo() {
    var rec = {
      id: uid(), exId: curEx,

      kind: "text", blobId: null, thumbId: null, mime: "",
      memo: memoForm(), tags: (curTag !== "all" && curTag !== "none") ? [curTag] : [], fav: false, bytes: 0,
      createdAt: Date.now()
    };
    DB.put("items", rec).then(function () {
      items.push(rec);
      items.sort(function (a, b) { return (a.createdAt || 0) - (b.createdAt || 0); });
      paint();
      openItem(rec.id);
      setTimeout(function () { var m = $("mMemo"); if (m) m.focus(); }, 260);
    }).catch(function (e) { toast(why(e), true); });
  }

  /* ============================================================
     録音・録画
     ============================================================ */
  var MIME_AUDIO = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/aac"];
  var MIME_VIDEO = ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm", "video/mp4"];
  var LIMIT = { audio: 30 * 60 * 1000, video: 5 * 60 * 1000 };

  function pickMime(cands) {
    if (!window.MediaRecorder || !MediaRecorder.isTypeSupported) return "";
    for (var i = 0; i < cands.length; i++) if (MediaRecorder.isTypeSupported(cands[i])) return cands[i];
    return "";
  }

  function record(kind) {
    if (!curEx) { toast("先に" + LL() + "をつくってください。", true); newExDialog(); return; }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) {
      toast("この端末では" + (kind === "audio" ? "録音" : "録画") + "できません。", true);
      return;
    }

    var isA = kind === "audio";
    var want = isA ? { audio: true }
      : { audio: true, video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 } } };

    var box = $("rec");
    box.className = "rec on";
    box.innerHTML = '<div class="rechint">' + (isA ? "マイク" : "カメラとマイク") + "の使用を許可してください…</div>"
      + '<div class="recbtns"><button class="ghost" id="recCancel">やめる</button></div>';
    $("recCancel").onclick = function () { box.className = "rec"; box.innerHTML = ""; document.body.style.overflow = ""; };
    document.body.style.overflow = "hidden";

    navigator.mediaDevices.getUserMedia(want).then(function (stream) {
      var mime = pickMime(isA ? MIME_AUDIO : MIME_VIDEO);
      var opts = {};
      if (mime) opts.mimeType = mime;
      opts.audioBitsPerSecond = 96000;
      if (!isA) opts.videoBitsPerSecond = 4000000;

      var mr;
      try { mr = new MediaRecorder(stream, opts); }
      catch (e1) {
        try { mr = new MediaRecorder(stream); }
        catch (e2) {
          stream.getTracks().forEach(function (t) { t.stop(); });
          box.className = "rec"; box.innerHTML = ""; document.body.style.overflow = "";
          toast("録音・録画を開始できませんでした。", true);
          return;
        }
      }

      var chunks = [], bytes = 0, t0 = Date.now(), tick = null, level = null, ac = null, stopped = false;

      box.innerHTML = (isA ? '<div class="levels" id="lv"></div>' : '<video id="prev" muted playsinline autoplay></video>')
        + '<div class="reclock"><span class="recdot"></span><span id="lock">00:00</span></div>'
        + '<div class="recmeter"><i id="mtr"></i></div>'
        + '<div class="rechint">' + (isA ? "プレスの説明はここに残しておけます。最長30分。" : "そのまま歩きながら回せます。最長5分。")
        + "<br>" + ((curTag !== "all" && curTag !== "none") ? "タグ：#" + esc(curTag) : "あとからタグを付けられます") + "</div>"
        + '<div class="recbtns"><button class="ghost" id="recAbort">破棄</button>'
        + '<button class="stopbtn" id="recStop">録り終える</button></div>';

      if (isA) {
        var lv = $("lv"), bars = [];
        for (var i = 0; i < 24; i++) { var el = document.createElement("i"); lv.appendChild(el); bars.push(el); }
        try {
          ac = new (window.AudioContext || window.webkitAudioContext)();
          var an = ac.createAnalyser(); an.fftSize = 64;
          ac.createMediaStreamSource(stream).connect(an);
          var buf = new Uint8Array(an.frequencyBinCount);
          level = setInterval(function () {
            an.getByteFrequencyData(buf);
            for (var j = 0; j < bars.length; j++) {
              bars[j].style.height = Math.max(10, (buf[Math.min(buf.length - 1, j)] / 255) * 100) + "%";
            }
          }, 80);
        } catch (e) {}
      } else {
        var pv = $("prev");
        pv.srcObject = stream;
        pv.play().catch(function () {});
      }

      function stop(discard) {
        if (stopped) return;
        stopped = true;
        clearInterval(tick); clearInterval(level);
        if (ac && ac.close) ac.close().catch(function () {});
        if (discard) chunks = [];
        try { if (mr.state !== "inactive") mr.stop(); } catch (e) {}
        stream.getTracks().forEach(function (t) { t.stop(); });
        if (discard) { box.className = "rec"; box.innerHTML = ""; document.body.style.overflow = ""; }
      }

      $("recAbort").onclick = function () { stop(true); toast("破棄しました"); };
      $("recStop").onclick = function () { stop(false); };

      tick = setInterval(function () {
        var el2 = Date.now() - t0;
        var l = $("lock"); if (l) l.textContent = clock(el2);
        var m = $("mtr"); if (m) m.style.width = Math.min(100, (el2 / LIMIT[kind]) * 100) + "%";
        if (el2 >= LIMIT[kind]) { stop(false); toast("上限に達したので録り終えました"); }
      }, 200);

      mr.ondataavailable = function (e) {
        if (e.data && e.data.size) { chunks.push(e.data); bytes += e.data.size; }
      };

      mr.onstop = function () {
        box.className = "rec"; box.innerHTML = ""; document.body.style.overflow = "";
        if (!chunks.length) return;
        var dur = Date.now() - t0;
        var blob = new Blob(chunks, { type: (mr.mimeType || "").split(";")[0] || (isA ? "audio/webm" : "video/webm") });
        var exAt = curEx;
        var tAt = (curTag !== "all" && curTag !== "none") ? [curTag] : [];
        var bid = uid();
        var rec = {
          id: uid(), exId: exAt, kind: kind,
          blobId: bid, thumbId: kind === "video" ? bid : null, mime: blob.type,
          memo: "", tags: tAt.slice(), fav: false,
          durMs: dur, bytes: blob.size, createdAt: Date.now()
        };
        progress(40);
        DB.putMany([["blobs", { id: bid, blob: blob }], ["items", rec]]).then(function () {
          progress(100);
          if (exAt === curEx) {
            items.push(rec);
            items.sort(function (a, b) { return (a.createdAt || 0) - (b.createdAt || 0); });
            paint();
          }
          gauge();
          toast((isA ? "録音" : "録画") + "を保存しました（" + mb(blob.size) + "）");
        }).catch(function (e) { progress(100); toast(why(e), true); });
      };

      try { mr.start(1000); }
      catch (e) {
        stop(true);
        toast("録音・録画を開始できませんでした。", true);
      }

    }).catch(function (e) {
      box.className = "rec"; box.innerHTML = ""; document.body.style.overflow = "";
      var n = e && e.name;
      if (n === "NotAllowedError") toast("マイク／カメラの使用が許可されませんでした。設定から許可してください。", true);
      else if (n === "NotFoundError") toast("マイク／カメラが見つかりませんでした。", true);
      else toast("マイク／カメラを使えませんでした。" + (n ? "（" + n + "）" : ""), true);
    });
  }

  /* ============================================================
     1点の詳細
     ============================================================ */
  var saveTimer = null;

  function openItem(id) {
    var it = itemById(id);
    if (!it) return;
    var list = visible(), pos = 0;
    for (var i = 0; i < list.length; i++) if (list[i].id === id) pos = i + 1;

    ensureUrls([it.blobId]).then(function () {
      var src = urlCache[it.blobId] || "";
      var media;
      /* 隣の1件へ送る矢印。指ではスワイプできるが、
         パソコンには払う動きがないので、押せるものを重ねておく */
      function stepArrows() {
        return '<button class="stepper prev" id="mPrev" aria-label="前の1件">'
          + '<svg><use href="#i-back"/></svg></button>'
          + '<button class="stepper next" id="mNext" aria-label="次の1件">'
          + '<svg><use href="#i-back"/></svg></button>';
      }
      if (it.kind === "photo") {
        media = '<div class="shotwrap">'
          + '<img class="shot big" id="mShot" src="' + src + '" alt="" '
          + 'role="button" tabindex="0" aria-label="大きく見る">'
          + stepArrows() + "</div>"
          + '<div class="fxrow" style="margin-top:6px">'
          + '<button class="ghost" id="mFix">編集する</button>'
          + (it.origId ? '<button class="ghost" id="mUnfix">元に戻す</button>' : "")
          + "</div>";
      }
      else if (it.kind === "video") media = '<div class="shotwrap">'
        + '<video class="play" id="mShot" src="' + src + '" controls playsinline preload="metadata"></video>'
        + stepArrows() + "</div>";
      else if (it.kind === "text") media = "";
      else if (it.kind === "file") media = fileTile(it, true) + '<button class="ghost" id="mOpen" style="justify-self:start">この書類を開く</button>';
      else media = '<audio src="' + src + '" controls preload="metadata"></audio>';

      var kindJa = kindName(it.kind);
      var stamp = new Date(it.createdAt || Date.now());

      sheet('<div class="panel-head">'
        + "<h3>" + pad2(pos) + " ／ " + kindJa + "</h3>"
        + '<div style="display:flex;gap:8px">'
        + '<button class="iconbtn" id="mFav" title="お気に入り" aria-pressed="' + (!!it.fav) + '" style="color:' + (it.fav ? "var(--mark)" : "var(--ink3)") + '"><svg><use href="#i-star"/></svg></button>'
        + '<button class="iconbtn ok" id="mClose" aria-label="完了"><svg><use href="#i-check"/></svg></button></div></div>'
        + '<div class="panel-body">'
        + media
        + fieldsHtml(it)
        + '<div class="field"><div class="labelrow"><label class="label" for="mMemo">メモ</label>'
        + voiceBtn("mVoice") + "</div>"
        + '<textarea class="ta" id="mMemo" placeholder="' + esc(memoHint()) + '">' + esc(it.memo || "") + "</textarea>"
        + ((!it.memo && memoForm()) ? '<button class="ghost" id="mForm" style="justify-self:start;margin-top:2px">＋ フォーマットを入れる</button>' : "")
        + '<div class="saveflag" id="mFlag"></div></div>'
        + '<div class="field"><label class="label" for="mTag">タグ</label>'
        + '<input class="inp" id="mTag" placeholder="＃タグを入れて Enter（何個でも）">'
        + '<div class="chipset" id="mTags"></div>'
        + '<div class="hintline">何個でも付けられます。＃を押すと、全フォルダから同じタグを集めます</div></div>'
        + '<div class="label">' + stamp.getFullYear() + "/" + pad2(stamp.getMonth() + 1) + "/" + pad2(stamp.getDate())
        + " " + pad2(stamp.getHours()) + ":" + pad2(stamp.getMinutes())
        + (it.bytes ? " ・ " + mb(it.bytes) : "") + (it.durMs ? " ・ " + clock(it.durMs) : "")
        + (it.w ? " ・ " + it.w + "×" + it.h : "")
        + (it.name ? ' ・ <span class="asis">' + esc(it.name) + "</span>" : "") + "</div>"
        + "</div>"
        + '<div class="panel-foot">'
        + '<button class="danger" id="mDel">削除</button>'
        + (it.blobId ? '<button class="ghost" id="mDl">この' + kindJa + "を共有</button>" : "<span></span>")
        + "</div>");

      var fx = $("mFix");
      if (fx) fx.onclick = function () {
        clearTimeout(saveTimer);
        var t = $("mMemo");
        if (t && t.value !== (it.memo || "")) save({ memo: t.value });
        fixSheet(it, function () { openItem(it.id); });
      };
      var ufx = $("mUnfix");
      if (ufx) ufx.onclick = function () {
        unfixItem(it, function () { openItem(it.id); });
      };

      $("mClose").onclick = function () {
        /* 700ミリ秒の自動保存を待たずに、いま書いてあるものを残してから閉じる */
        clearTimeout(saveTimer);
        fw.flush();
        var t = $("mMemo");
        if (t && t.value !== (it.memo || "")) save({ memo: t.value });
        closeSheet();
      };
      var fw = wireFields($("panel"), it, function (p) { save(p); });
      wireVoice("mVoice", "mMemo");

      /* 左右スワイプで隣の1件へ */
      function step(d) {
        var l = visible(), i = -1;
        for (var k = 0; k < l.length; k++) if (l[k].id === id) i = k;
        var t = l[i + d];
        if (t) openItem(t.id);
        else toast(d > 0 ? "最後の1件です" : "最初の1件です");
      }
      var shot = $("mShot");
      if (shot) attachSwipe(shot, function () { step(-1); }, function () { step(1); });
      /* 写真を押したら画面いっぱいで見る。払って送る動きとぶつからないよう、
         指が動かずに離れたときだけ開く */
      if (shot && it.kind === "photo") {
        var px = 0, py = 0;
        shot.addEventListener("pointerdown", function (e) { px = e.clientX; py = e.clientY; });
        shot.addEventListener("pointerup", function (e) {
          if (Math.abs(e.clientX - px) > 8 || Math.abs(e.clientY - py) > 8) return;
          bigView(shot.src);
        });
        shot.addEventListener("keydown", function (e) {
          if (e.key === "Enter" || e.key === " ") { e.preventDefault(); bigView(shot.src); }
        });
      }

      var pv = $("mPrev"), nx = $("mNext");
      if (pv && nx) {
        pv.disabled = pos <= 1;
        nx.disabled = pos >= list.length;
        pv.onclick = function () { step(-1); };
        nx.onclick = function () { step(1); };
      }

      var op = $("mOpen");
      if (op) op.onclick = function () {
        /* 中身はこのアプリでは開かない。端末の持っているアプリに任せる */
        DB.get("blobs", it.blobId).then(function (r) {
          if (!r || !r.blob) throw new Error("元のデータが見つかりませんでした。");
          var u = URL.createObjectURL(r.blob);
          var w = window.open(u, "_blank");
          if (!w) { var link = document.createElement("a"); link.href = u; link.download = it.name || ("書類." + extOf(it)); link.click(); }
          setTimeout(function () { URL.revokeObjectURL(u); }, 60000);
        }).catch(function (e) { toast(why(e), true); });
      };

      var tags = (it.tags || []).slice();
      function sugHtml() {
        var pool = browseAll || items;
        var count = {};
        pool.forEach(function (x) {
          (x.tags || []).forEach(function (t) { if (tags.indexOf(t) < 0) count[t] = (count[t] || 0) + 1; });
        });
        var keys = Object.keys(count).sort(function (a, b) { return count[b] - count[a]; }).slice(0, 8);
        if (!keys.length) return "";
        return '<div class="tagsug">' + keys.map(function (t) {
          return '<button data-sug="' + esc(t) + '">＋ #' + esc(t) + "</button>";
        }).join("") + "</div>";
      }
      function paintTags() {
        $("mTags").innerHTML = tags.map(function (t, i) {
          return '<span class="chip"><button class="tap" data-find="' + esc(t) + '">#' + esc(t) + "</button>"
            + '<button class="rm" data-tag="' + i + '" aria-label="' + esc(t) + 'を外す">×</button></span>';
        }).join("") + sugHtml();
        Array.prototype.forEach.call($("mTags").querySelectorAll("[data-tag]"), function (b) {
          b.onclick = function () {
            tags.splice(parseInt(b.getAttribute("data-tag"), 10), 1);
            paintTags(); save({ tags: tags });
          };
        });
        Array.prototype.forEach.call($("mTags").querySelectorAll("[data-find]"), function (b) {
          b.onclick = function () { searchByTag(b.getAttribute("data-find")); };
        });
        Array.prototype.forEach.call($("mTags").querySelectorAll("[data-sug]"), function (b) {
          b.onclick = function () {
            var t = b.getAttribute("data-sug");
            if (tags.indexOf(t) < 0) { tags.push(t); paintTags(); save({ tags: tags }); }
          };
        });
      }
      paintTags();

      function save(patch) {
        Object.keys(patch).forEach(function (k) { it[k] = patch[k]; });
        var f = $("mFlag");
        if (f) f.textContent = "保存中…";
        DB.put("items", it).then(function () {
          if (f) {
            f.textContent = "保存しました";
            setTimeout(function () { if (f) f.textContent = ""; }, 1400);
          }
          paintRail(); paintStage();
        }).catch(function (e) { if (f) f.textContent = why(e); });
      }

      $("mMemo").oninput = function () {
        var v = this.value;
        clearTimeout(saveTimer);
        $("mFlag").textContent = "…";
        saveTimer = setTimeout(function () { save({ memo: v }); }, 700);
      };
      var fb = $("mForm");
      if (fb) fb.onclick = function () {
        var t = $("mMemo");
        t.value = memoForm();
        t.focus();
        try { t.setSelectionRange(t.value.indexOf("\n") > 0 ? t.value.indexOf("\n") : t.value.length, t.value.indexOf("\n") > 0 ? t.value.indexOf("\n") : t.value.length); } catch (e) {}
        save({ memo: t.value });
        fb.remove();
      };

      $("mTag").onkeydown = function (e) {
        if (e.key !== "Enter") return;
        e.preventDefault();
        var v = this.value.trim();
        if (!v) return;
        if (tags.indexOf(v) < 0) { tags.push(v); paintTags(); save({ tags: tags }); }
        this.value = "";
      };
      $("mFav").onclick = function () {
        var next = !it.fav;
        this.setAttribute("aria-pressed", String(next));
        this.style.color = next ? "var(--mark)" : "var(--ink3)";
        save({ fav: next });
      };
      $("mDel").onclick = function () {
        askYesNo({
          title: "この" + kindJa + "を削除",
          body: "付けたメモとタグもいっしょに消えます。取り消せません。",
          ok: "削除する"
        }, function () {
          var kill = [["items", it.id]];
          if (it.blobId) kill.push(["blobs", it.blobId]);
          if (it.thumbId && it.thumbId !== it.blobId) kill.push(["blobs", it.thumbId]);
          DB.delMany(kill).then(function () {
            items = items.filter(function (x) { return x.id !== it.id; });
            forgetFromBrowse(it.id);
            closeSheet(); paint(); gauge(); toast("削除しました");
          }).catch(function (e) { toast(why(e), true); });
        });
      };
      var dl = $("mDl");
      if (dl) dl.onclick = function () {
        var ext = extOf(it);
        /* 取り込んだ書類は、元のファイル名のまま渡す。相手が探しやすい */
        var fname = (it.kind === "file" && it.name)
          ? it.name
          : safeName((exById(curEx) || {}).name) + "_" + pad2(pos) + "." + ext;
        DB.get("blobs", it.blobId).then(function (r) {
          if (!r || !r.blob) throw new Error("元のデータが見つかりませんでした。");
          return handOver(r.blob, fname);
        }).then(function (how) {
          if (how !== "cancel") toast("書き出しました");
        }).catch(function (e) { toast(why(e), true); });
      };
    });
  }


  /* ============================================================
     写真を直す（回転・切り抜き・明るさ）
     ------------------------------------------------------------
     見えているとおりに保存されることが何より大事なので、
     下書きも仕上がりも render() ひとつで描く。大きさが違うだけ。
     二重に計算を書くと、必ずどこかでずれる。

     ずらし量（st.x / st.y）は画素ではなく「枠に対する割合」で持つ。
     こうしておくと、小さい下書きで決めた位置が、そのまま
     大きい仕上がりでも同じ場所になる。
     ============================================================ */

  /* 切り抜きの形。そのまま＝写真の形を変えない */
  var CUTS = [
    { k: "as", t: "そのまま", r: 0 },
    { k: "sq", t: "1:1", r: 1 },
    { k: "p45", t: "4:5", r: 4 / 5 },
    { k: "l43", t: "4:3", r: 4 / 3 },
    { k: "l169", t: "16:9", r: 16 / 9 }
  ];

  /* 写真の編集で選べる切り抜き。クリップボードのトリミング（CUTS）とは別に持つ。
     「4:5」のような比では分かりにくいので、縦・横・正方形の言葉にする */
  var FX_CUTS = [
    { k: "as",   t: "そのまま", r: 0 },
    { k: "free", t: "自由",     r: -1 },
    { k: "tall", t: "縦",       r: 3 / 4 },
    { k: "wide", t: "横",       r: 4 / 3 },
    { k: "sq",   t: "正方形",   r: 1 }
  ];
  var PAD_COLORS = [{ k: "#ffffff", t: "白" }, { k: "#000000", t: "黒" }];

  function fixSheet(it, after) {
    if (!it || it.kind !== "photo" || !it.blobId) return;

    var rot = 0, bri = 100, con = 100, cut = "as";
    var st = { s: 1, x: 0, y: 0 };
    /* 自由のときの枠。回したあとの写真に対する割合で持つ */
    var fr = { x: 0.05, y: 0.05, w: 0.9, h: 0.9 };
    /* 余白。写真の長いほうの辺に対する%。色は白か黒 */
    var pad = 0, padCol = "#ffffff";
    /* モザイク。なぞった線を、写真の部分（余白を除く）に対する割合で持つ。
       {r: 太さ（横幅に対する割合）, pts: [[x, y], ...]} の並び */
    var marks = [], brush = 5;
    var im = null, nat = { w: 0, h: 0 };

    /* 回したあとの、元画像の向き */
    function srcW() { return rot % 180 === 0 ? nat.w : nat.h; }
    function srcH() { return rot % 180 === 0 ? nat.h : nat.w; }
    function ratio() {
      for (var i = 0; i < FX_CUTS.length; i++) if (FX_CUTS[i].k === cut) return FX_CUTS[i].r;
      return 0;
    }
    function isFree() { return cut === "free"; }

    /* 写真の部分（余白を除く）の仕上がりの縦横。
       切り抜きで実際に使える画素を超えて大きくはしない（元にない細かさを水増ししない） */
    function innerSize() {
      var r = ratio(), aw, ah;
      if (isFree()) { aw = fr.w * srcW(); ah = fr.h * srcH(); }
      else if (r <= 0) { aw = srcW(); ah = srcH(); }
      else {
        var sr = srcW() / srcH();
        aw = r >= sr ? srcW() : srcH() * r;
        ah = aw / r;
      }
      var long = Math.max(aw, ah);
      var k = Math.min(photoSize().edge, long) / long;
      return { w: Math.max(1, Math.round(aw * k)), h: Math.max(1, Math.round(ah * k)) };
    }
    function padPx(w, h) { return Math.round(Math.max(w, h) * pad / 100); }

    function clampST(W, H) {
      var cover = Math.max(W / srcW(), H / srcH()), s = cover * st.s;
      var ow = srcW() * s, oh = srcH() * s;
      var mx = Math.max(0, (ow - W) / 2) / W;
      var my = Math.max(0, (oh - H) / 2) / H;
      st.x = Math.max(-mx, Math.min(mx, st.x));
      st.y = Math.max(-my, Math.min(my, st.y));
    }

    /* 枠いっぱいに写真を置く（指でずらす・つまむの分も入れて）。明るさはここでは触らない */
    function render(g, W, H, q) {
      var p = q || st;
      var cover = Math.max(W / srcW(), H / srcH()), s = cover * p.s;
      g.clearRect(0, 0, W, H);
      g.save();
      g.imageSmoothingQuality = "high";
      g.translate(W / 2 + p.x * W, H / 2 + p.y * H);
      g.rotate(rot * Math.PI / 180);
      g.drawImage(im, -nat.w * s / 2, -nat.h * s / 2, nat.w * s, nat.h * s);
      g.restore();
    }
    /* 自由の枠で切った部分だけを、W×H に描く */
    function renderFree(g, W, H) {
      var k = W / (fr.w * srcW());
      g.clearRect(0, 0, W, H);
      g.save();
      g.imageSmoothingQuality = "high";
      g.translate(-fr.x * srcW() * k, -fr.y * srcH() * k);
      g.scale(k, k);
      g.translate(srcW() / 2, srcH() / 2);
      g.rotate(rot * Math.PI / 180);
      g.drawImage(im, -nat.w / 2, -nat.h / 2, nat.w, nat.h);
      g.restore();
    }
    function renderInner(g, W, H) { if (isFree()) renderFree(g, W, H); else render(g, W, H); }

    /* なぞったところだけ、粗い升目にする。升目の大きさは横幅の1/36（下書きも仕上がりも同じ見え方） */
    function mosaic(g, W, H) {
      if (!marks.length) return;
      var cell = Math.max(4, Math.round(W / 36));
      var sw = Math.max(1, Math.round(W / cell)), sh = Math.max(1, Math.round(H / cell));
      var sm = document.createElement("canvas");
      sm.width = sw; sm.height = sh;
      var gs = sm.getContext("2d");
      gs.drawImage(g.canvas, 0, 0, W, H, 0, 0, sw, sh);
      g.save();
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.beginPath();
      marks.forEach(function (m) {
        var rr = m.r * W;
        m.pts.forEach(function (q) { g.moveTo(q[0] * W + rr, q[1] * H); g.arc(q[0] * W, q[1] * H, rr, 0, Math.PI * 2); });
      });
      g.clip();
      g.imageSmoothingEnabled = false;
      g.drawImage(sm, 0, 0, sw, sh, 0, 0, W, H);
      g.restore();
    }
    /* 切り抜き・回転・位置が変わると、モザイクの場所がずれる。そのときは消す */
    function geomChanged() { if (marks.length) { marks = []; say("モザイクを消しました"); } }

    /* 明るさとコントラスト。下書きはCSSに任せ、仕上がりだけ自前で計算する。
       canvas の filter は古いiPhoneで効かないことがあるため */
    function tone(g, W, H) {
      if (bri === 100 && con === 100) return;
      var d = g.getImageData(0, 0, W, H), a = d.data;
      var b = bri / 100, c = con / 100;
      var lut = new Uint8ClampedArray(256);
      for (var v = 0; v < 256; v++) lut[v] = (v * b - 127.5) * c + 127.5;
      for (var i = 0; i < a.length; i += 4) {
        a[i] = lut[a[i]]; a[i + 1] = lut[a[i + 1]]; a[i + 2] = lut[a[i + 2]];
      }
      g.putImageData(d, 0, 0);
    }

    function segRow(list, cur, attr) {
      return list.map(function (c) {
        return '<button data-' + attr + '="' + c.k + '" aria-pressed="' + (c.k === cur) + '">'
          + esc(c.t) + "</button>";
      }).join("");
    }

    /* 画面いっぱいの黒い編集画面。写真を大きく出し、道具は下に固定する
       （インスタの編集画面と同じ並び：写真／道具の中身／道具のアイコン／キャンセル・完了） */
    var TOOLS = [
      { k: "cut",  t: "切り抜き", ic: "i-crop" },
      { k: "turn", t: "回転",     ic: "i-rotate" },
      { k: "bri",  t: "明るさ",   ic: "i-sun" },
      { k: "con",  t: "くっきり", ic: "i-contrast" },
      { k: "pad",  t: "余白",     ic: "i-frame" },
      { k: "mos",  t: "モザイク", ic: "i-mosaic" }
    ];
    var tool = "cut", picking = false;
    var full = document.createElement("div");
    full.className = "fxfull";
    full.id = "fxFull";
    full.setAttribute("role", "dialog");
    full.setAttribute("aria-label", "編集する");
    full.innerHTML = '<div class="fxtop"><button class="fxtxt" id="fxReset">はじめに戻す</button>'
      + '<span class="fxsay" id="fxSay"></span></div>'
      + '<div class="fxstage" id="fxStage"><div class="cropbox fxbox" id="fxBox"><canvas id="fxCv"></canvas>'
      + '<div class="fxfr" id="fxFr" hidden><i data-h="nw"></i><i data-h="ne"></i><i data-h="sw"></i><i data-h="se"></i></div>'
      + "</div></div>"
      + '<div class="fxpanel" id="fxPanel"></div>'
      + '<div class="fxtools" id="fxTools">' + TOOLS.map(function (x) {
          return '<button data-tool="' + x.k + '"><span class="fxic"><svg><use href="#' + x.ic + '"/></svg></span>'
            + "<span>" + esc(x.t) + "</span></button>";
        }).join("") + "</div>"
      + '<div class="fxbar"><button class="fxtxt" id="fxNo">キャンセル</button>'
      + '<b id="fxName"></b><button class="fxtxt fxdone" id="fxOk">完了</button></div>';
    document.body.appendChild(full);
    document.documentElement.classList.add("fxopen");

    var box = $("fxBox"), cv = $("fxCv"), frEl = $("fxFr");
    function say(t, bad) {
      var e = $("fxSay");
      if (e) { e.textContent = t || ""; e.style.color = bad ? "#ff8a80" : ""; }
    }
    function onKey(e) { if (e.key === "Escape") { e.stopPropagation(); cancel(); } }
    function onSize() { paintFix(); }
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onSize);
    function fxClose() {
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onSize);
      document.documentElement.classList.remove("fxopen");
      if (full.parentNode) full.parentNode.removeChild(full);
    }
    function cancel() { fxClose(); if (after) after(); }

    function slider(id, min, max, val) {
      return '<input class="zoom fxzoom" id="' + id + '" type="range" min="' + min + '" max="' + max
        + '" value="' + val + '" step="1">';
    }
    /* 選んだ道具の中身を、アイコンの上に出す */
    function showTool() {
      var pn = $("fxPanel");
      if (!pn) return;
      var html = "";
      if (tool === "cut") {
        html = '<div class="segs fxsegs" id="fxCuts">' + segRow(FX_CUTS, cut, "cut") + "</div>"
          + (isFree() ? "" : '<div class="fxline"><span>大きさ</span>' + slider("fxZoom", 100, 320, Math.round(st.s * 100)) + "</div>");
      } else if (tool === "turn") {
        html = '<div class="fxturn"><button class="fxtxt" id="fxL">↺ 左に90°</button>'
          + '<button class="fxtxt" id="fxR">↻ 右に90°</button></div>';
      } else if (tool === "bri") {
        html = '<div class="fxline">' + slider("fxBri", 50, 160, bri) + "</div>";
      } else if (tool === "con") {
        html = '<div class="fxline">' + slider("fxCon", 60, 180, con) + "</div>";
      } else if (tool === "mos") {
        html = '<div class="fxturn"><button class="fxtxt" id="fxMosBack">1つ戻す</button>'
          + '<button class="fxtxt" id="fxMosClear">全部消す</button></div>'
          + '<div class="fxline"><span>太さ</span>' + slider("fxBrush", 2, 12, brush) + "</div>";
      } else {
        /* 余白の色：白・黒のほか、写真の中から拾う（スポイト）か、好きな色を選ぶ */
        var preset = padCol === "#ffffff" || padCol === "#000000";
        html = '<div class="segs fxsegs" id="fxPadCol">' + segRow(PAD_COLORS, padCol, "pc")
          + '<button id="fxPick" aria-pressed="' + picking + '">スポイト</button>'
          + '<label class="fxany" aria-pressed="' + (!preset && !picking) + '">'
          + '<span class="fxchip" style="background:' + padCol + '"></span>好きな色'
          + '<input type="color" id="fxColor" value="' + padCol + '"></label>'
          + "</div>"
          + (picking ? '<div class="fxline"><span>写真の色を押す</span></div>'
                     : '<div class="fxline"><span>太さ</span>' + slider("fxPad", 0, 25, pad) + "</div>");
      }
      pn.innerHTML = html;
      Array.prototype.forEach.call(document.querySelectorAll("#fxTools [data-tool]"), function (b) {
        b.setAttribute("aria-pressed", String(b.getAttribute("data-tool") === tool));
      });
      var nm = $("fxName");
      TOOLS.forEach(function (x) { if (x.k === tool && nm) nm.textContent = x.t; });
      Array.prototype.forEach.call(pn.querySelectorAll("[data-cut]"), function (b) {
        b.onclick = function () {
          cut = b.getAttribute("data-cut");
          geomChanged();
          if (isFree()) fr = { x: 0.05, y: 0.05, w: 0.9, h: 0.9 };
          showTool(); paintFix();
        };
      });
      Array.prototype.forEach.call(pn.querySelectorAll("[data-pc]"), function (b) {
        b.onclick = function () { padCol = b.getAttribute("data-pc"); picking = false; if (!pad) pad = 6; showTool(); paintFix(); };
      });
      var pk = $("fxPick"); if (pk) pk.onclick = function () { picking = !picking; if (!pad) pad = 6; showTool(); paintFix(); };
      var cl = $("fxColor"); if (cl) cl.oninput = function () { padCol = this.value; picking = false; if (!pad) pad = 6; paintFix();
        var ch = full.querySelector(".fxchip"); if (ch) ch.style.background = padCol; };
      if (cl) cl.onchange = function () { showTool(); };
      var z = $("fxZoom"); if (z) z.oninput = function () { geomChanged(); st.s = parseInt(this.value, 10) / 100; paintFix(); };
      var bi = $("fxBri"); if (bi) bi.oninput = function () { bri = parseInt(this.value, 10); paintFix(); };
      var ci = $("fxCon"); if (ci) ci.oninput = function () { con = parseInt(this.value, 10); paintFix(); };
      var pd = $("fxPad"); if (pd) pd.oninput = function () { pad = parseInt(this.value, 10); paintFix(); };
      var bs = $("fxBrush"); if (bs) bs.oninput = function () { brush = parseInt(this.value, 10); };
      var mb = $("fxMosBack"); if (mb) mb.onclick = function () { marks.pop(); paintFix(); };
      var mc = $("fxMosClear"); if (mc) mc.onclick = function () { marks = []; paintFix(); };
      var l = $("fxL"); if (l) l.onclick = function () { turn(270); };
      var r = $("fxR"); if (r) r.onclick = function () { turn(90); };
    }
    function turn(d) {
      geomChanged();
      rot = (rot + d) % 360; st.x = 0; st.y = 0;
      fr = { x: 0.05, y: 0.05, w: 0.9, h: 0.9 };
      paintFix();
    }
    Array.prototype.forEach.call(document.querySelectorAll("#fxTools [data-tool]"), function (b) {
      b.onclick = function () { tool = b.getAttribute("data-tool"); picking = false; showTool(); paintFix(); };
    });

    /* 自由の枠を動かしているあいだは、写真全体を出して枠を重ねる */
    function framing() { return isFree() && tool === "cut"; }

    function paintFix() {
      if (!im || !$("fxStage")) return;
      var editing = framing();
      var inner = editing ? { w: srcW(), h: srcH() } : innerSize();
      var m = editing ? 0 : padPx(inner.w, inner.h);
      /* 写真の置き場（道具を除いた残り全部）に、余白ごと縦横比を保って入れる */
      var stg = $("fxStage");
      var roomW = Math.max(120, stg.clientWidth - 24), roomH = Math.max(120, stg.clientHeight - 24);
      var f = Math.min(roomW / (inner.w + 2 * m), roomH / (inner.h + 2 * m));
      var W = Math.max(1, Math.round(inner.w * f)), H = Math.max(1, Math.round(inner.h * f));
      var M = Math.round(m * f);
      box.style.boxSizing = "border-box";
      box.style.padding = M + "px";
      box.style.background = M ? padCol : "#fff";
      box.style.width = (W + 2 * M) + "px";
      box.style.height = (H + 2 * M) + "px";
      box.classList.toggle("nogrid", !!M || editing || tool === "mos");
      box.classList.toggle("picking", picking);
      box.classList.toggle("painting", tool === "mos");
      var dpr = Math.min(2, window.devicePixelRatio || 1);
      cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
      cv.style.width = W + "px"; cv.style.height = H + "px";
      var g = cv.getContext("2d");
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (editing) render(g, W, H, { s: 1, x: 0, y: 0 });
      else if (isFree()) renderFree(g, W, H);
      else { clampST(W, H); render(g, W, H); }
      if (!editing) mosaic(g, cv.width, cv.height);
      cv.style.filter = "brightness(" + bri + "%) contrast(" + con + "%)";
      frEl.hidden = !editing;
      if (editing) {
        frEl.style.left = (M + fr.x * W) + "px";
        frEl.style.top = (M + fr.y * H) + "px";
        frEl.style.width = (fr.w * W) + "px";
        frEl.style.height = (fr.h * H) + "px";
      }
    }

    showTool();
    DB.get("blobs", it.origId || it.blobId).then(function (r) {
      if (!r || !r.blob) throw new Error("元の写真が見つかりませんでした。");
      return decode(r.blob);
    }).then(function (bmp) {
      im = bmp.el || bmp;
      nat = { w: im.width || im.naturalWidth, h: im.height || im.naturalHeight };
      paintFix();
    }).catch(function (e) { say(why(e), true); });

    $("fxNo").onclick = cancel;
    $("fxReset").onclick = function () {
      rot = 0; bri = 100; con = 100; cut = "as"; st = { s: 1, x: 0, y: 0 };
      fr = { x: 0.05, y: 0.05, w: 0.9, h: 0.9 }; pad = 0; padCol = "#ffffff"; picking = false; marks = [];
      showTool();
      paintFix();
    };

    /* 指で動かす。
       自由の枠を出しているとき：角を引くと大きさ、枠の中を引くと位置。
       それ以外：写真をずらす、2本指でつまむと大きさ */
    var pts = {}, base = null, drag = null, MIN = 0.08;
    box.addEventListener("pointerdown", function (e) {
      /* スポイト：押したところの色を、余白の色にする */
      if (picking) {
        var rc = cv.getBoundingClientRect();
        var px = Math.round((e.clientX - rc.left) * cv.width / rc.width);
        var py = Math.round((e.clientY - rc.top) * cv.height / rc.height);
        if (px >= 0 && py >= 0 && px < cv.width && py < cv.height) {
          try {
            var d = cv.getContext("2d").getImageData(px, py, 1, 1).data;
            padCol = "#" + [d[0], d[1], d[2]].map(function (v) { return ("0" + v.toString(16)).slice(-2); }).join("");
          } catch (er) {}
          picking = false;
          showTool(); paintFix();
        }
        return;
      }
      box.setPointerCapture(e.pointerId);
      pts[e.pointerId] = { x: e.clientX, y: e.clientY }; base = null;
      drag = null;
      if (tool === "mos" && !framing()) {
        var r0 = cv.getBoundingClientRect();
        drag = { mos: { r: brush / 100, pts: [] } };
        marks.push(drag.mos);
        drag.mos.pts.push([(e.clientX - r0.left) / r0.width, (e.clientY - r0.top) / r0.height]);
        paintFix();
        return;
      }
      if (framing()) {
        var h = e.target.getAttribute && e.target.getAttribute("data-h");
        if (h || e.target === frEl) drag = { h: h || "move", x: e.clientX, y: e.clientY, f: { x: fr.x, y: fr.y, w: fr.w, h: fr.h } };
      }
    });
    box.addEventListener("pointermove", function (e) {
      if (!pts[e.pointerId]) return;
      var W = cv.clientWidth || 1, H = cv.clientHeight || 1;
      if (drag && drag.mos) {
        var r1 = cv.getBoundingClientRect();
        var u = (e.clientX - r1.left) / r1.width, v = (e.clientY - r1.top) / r1.height;
        var last = drag.mos.pts[drag.mos.pts.length - 1];
        /* 太さの半分ずつ点を置く。速くなぞっても途切れないように */
        var step = drag.mos.r * 0.5, dist = Math.hypot((u - last[0]), (v - last[1]) * r1.height / r1.width);
        var n = Math.max(1, Math.ceil(dist / step));
        for (var j = 1; j <= n; j++) drag.mos.pts.push([last[0] + (u - last[0]) * j / n, last[1] + (v - last[1]) * j / n]);
        paintFix();
        return;
      }
      if (tool === "mos") return;
      if (framing()) {
        if (!drag) return;
        var dx = (e.clientX - drag.x) / W, dy = (e.clientY - drag.y) / H, o = drag.f;
        var x1 = o.x, y1 = o.y, x2 = o.x + o.w, y2 = o.y + o.h;
        if (drag.h === "move") {
          var nx = Math.max(0, Math.min(1 - o.w, o.x + dx)), ny = Math.max(0, Math.min(1 - o.h, o.y + dy));
          fr = { x: nx, y: ny, w: o.w, h: o.h };
        } else {
          if (drag.h.indexOf("w") >= 0) x1 = Math.max(0, Math.min(x2 - MIN, o.x + dx));
          if (drag.h.indexOf("e") >= 0) x2 = Math.min(1, Math.max(x1 + MIN, o.x + o.w + dx));
          if (drag.h.indexOf("n") >= 0) y1 = Math.max(0, Math.min(y2 - MIN, o.y + dy));
          if (drag.h.indexOf("s") >= 0) y2 = Math.min(1, Math.max(y1 + MIN, o.y + o.h + dy));
          fr = { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
        }
        paintFix();
        return;
      }
      if (isFree()) return;
      var ids = Object.keys(pts);
      geomChanged();
      if (ids.length === 1) {
        st.x += (e.clientX - pts[e.pointerId].x) / W;
        st.y += (e.clientY - pts[e.pointerId].y) / H;
        pts[e.pointerId] = { x: e.clientX, y: e.clientY };
        paintFix();
      } else if (ids.length >= 2) {
        pts[e.pointerId] = { x: e.clientX, y: e.clientY };
        var a = pts[ids[0]], b = pts[ids[1]];
        var d = Math.hypot(a.x - b.x, a.y - b.y);
        if (base == null) { base = { d: d, s: st.s }; return; }
        st.s = Math.max(1, Math.min(3.2, base.s * (d / base.d)));
        if ($("fxZoom")) $("fxZoom").value = Math.round(st.s * 100);
        paintFix();
      }
    });
    ["pointerup", "pointercancel"].forEach(function (k) {
      box.addEventListener(k, function (e) { delete pts[e.pointerId]; base = null; drag = null; });
    });

    /* 仕上げ。写真の部分を描いて明るさを入れ、そのまわりに余白をつける。
       k は大きさの倍率（小さい絵を作るとき 1 より小さくする） */
    function bake(k, q) {
      var inner = innerSize(), m = padPx(inner.w, inner.h);
      var iw = Math.max(1, Math.round(inner.w * k)), ih = Math.max(1, Math.round(inner.h * k));
      var M = Math.round(m * k);
      var ci = document.createElement("canvas");
      ci.width = iw; ci.height = ih;
      var gi = ci.getContext("2d");
      renderInner(gi, iw, ih);
      mosaic(gi, iw, ih);
      tone(gi, iw, ih);
      var c = ci;
      if (M) {
        c = document.createElement("canvas");
        c.width = iw + 2 * M; c.height = ih + 2 * M;
        var g = c.getContext("2d");
        g.fillStyle = padCol;
        g.fillRect(0, 0, c.width, c.height);
        g.drawImage(ci, M, M);
      }
      return new Promise(function (res, rej) {
        c.toBlob(function (b) { b ? res({ blob: b, w: c.width, h: c.height }) : rej(new Error("画像を作れませんでした。")); },
                 "image/jpeg", q);
      });
    }

    $("fxOk").onclick = function () {
      if (!im) return;
      say("書き出しています…");
      var inner = innerSize(), m = padPx(inner.w, inner.h);
      var long = Math.max(inner.w, inner.h) + 2 * m;
      Promise.all([bake(1, photoSize().q), bake(Math.min(1, 400 / long), 0.72)])
        .then(function (r) { return saveFixed(it, r[0], r[1]); })
        .then(function () { fxClose(); toast("直しました"); if (after) after(); })
        .catch(function (e) { say(why(e), true); });
    };
  }

  /* 直したものを入れ替える。いちばん最初の1回だけ、元の写真を
     別にとっておく。あとで「元に戻す」ができるように */
  function saveFixed(it, full, thumb) {
    var rows = [];
    var first = !it.origId;
    if (first) {
      it.origId = uid();
      rows.push(["blobs", { id: it.origId, blob: null }]);   /* 下で入れ替える */
    }
    return (first
      ? DB.get("blobs", it.blobId).then(function (r) {
          rows[0] = ["blobs", { id: it.origId, blob: r && r.blob }];
        })
      : Promise.resolve()
    ).then(function () {
      rows.push(["blobs", { id: it.blobId, blob: full.blob }]);
      rows.push(["blobs", { id: it.thumbId, blob: thumb.blob }]);
      it.w = full.w; it.h = full.h;
      it.bytes = full.blob.size + thumb.blob.size;
      it.fixedAt = Date.now();
      rows.push(["items", it]);
      return DB.putMany(rows);
    }).then(function () { return freshenItem(it); });
  }

  /* 中身を差し替えたので、画面が持っている古い見た目を捨てる */
  function freshenItem(it) {
    syncBrowse([it]);
    [it.blobId, it.thumbId].forEach(function (k) {
      if (k && urlCache[k]) { try { URL.revokeObjectURL(urlCache[k]); } catch (e) {} delete urlCache[k]; }
    });
    return ensureUrls([it.blobId, it.thumbId]).then(function () {
      paintStage();
    });
  }

  function unfixItem(it, after) {
    if (!it.origId) return;
    DB.get("blobs", it.origId).then(function (r) {
      if (!r || !r.blob) throw new Error("元の写真が残っていませんでした。");
      return Promise.all([shrink(r.blob, photoSize().edge, photoSize().q), shrink(r.blob, 400, 0.72)])
        .then(function (x) {
          it.w = x[0].w; it.h = x[0].h;
          it.bytes = x[0].blob.size + x[1].blob.size;
          delete it.fixedAt;
          var oid = it.origId; delete it.origId;
          return DB.putMany([
            ["blobs", { id: it.blobId, blob: x[0].blob }],
            ["blobs", { id: it.thumbId, blob: x[1].blob }],
            ["items", it]
          ]).then(function () { return DB.del("blobs", oid).catch(function () {}); });
        });
    }).then(function () {
      return freshenItem(it);
    }).then(function () {
      closeSheet(); toast("元に戻しました"); if (after) after();
    }).catch(function (e) { toast(why(e), true); });
  }

  /* ============================================================
     書き出し
     ============================================================ */
  function notesMarkdown(ex, src) {
    var list = (src || items).slice().sort(function (a, b) { return (a.createdAt || 0) - (b.createdAt || 0); });
    var L = [];
    L.push("# " + ex.name);
    var head = [];
    if (ex.cat) head.push(ex.cat);
    if (ex.date) head.push(ex.date);
    if (ex.venue) head.push(ex.venue);
    if (head.length) L.push(head.join(" ／ "));
    if (ex.note) { L.push(""); L.push("> " + ex.note.replace(/\n/g, "\n> ")); }
    L.push("");
    L.push(list.length + " 点（写真 " + list.filter(function (i) { return i.kind === "photo"; }).length
      + " ／ 録音 " + list.filter(function (i) { return i.kind === "audio"; }).length
      + " ／ 動画 " + list.filter(function (i) { return i.kind === "video"; }).length
      + " ／ メモ " + list.filter(function (i) { return i.kind === "text"; }).length
      + " ／ 書類 " + list.filter(function (i) { return i.kind === "file"; }).length + "）");
    L.push("");

    list.forEach(function (it, n) {
      var kindJa = kindName(it.kind);
      var t = new Date(it.createdAt || 0);
      L.push("");
      L.push("## " + pad2(n + 1) + ". " + kindJa
        + "（" + pad2(t.getHours()) + ":" + pad2(t.getMinutes())
        + (it.durMs ? " ・ " + clock(it.durMs) : "") + "）" + (it.fav ? " ★" : "")
        + (it.kind === "file" && it.name ? "\n" + it.name : ""));
      /* 写真の項目（評価・価格…）。AIや原稿に渡したとき、メモと一緒に読めるように */
      var fl = fieldLine(it);
      if (fl) L.push(fl);
      if (it.memo) L.push(it.memo);
      if (it.tags && it.tags.length) L.push((it.tags || []).map(function (x) { return "#" + x; }).join(" "));
    });
    return { text: L.join("\n"), list: list };
  }

  /* exId を渡すと、開いていないフォルダでも書き出せる */
  function exportNotes(exId) {
    var id = exId || curEx;
    if (!id) { toast("先に" + LL() + "を選んでください。", true); return; }
    var ex = exById(id);
    if (!ex) return;

    /* 棚に戻ると items は空になるので、いま開いているときだけ使い回す */
    var live = screen === "folder" && id === curEx;
    (live ? Promise.resolve(items) : DB.byEx(id)).then(function (src) {
      if (!src.length) { toast("書き出すものがまだありません。", true); return; }
      exportSheet(ex, src);
    }).catch(function (e) { toast(why(e), true); });
  }

  /* 共有シートに写真そのものを渡せる端末か。
     ZIPのままだと、インスタなど「画像を受け取る」相手が出てこない */
  function canSharePics() {
    try {
      return !!(navigator.canShare && navigator.share
        && navigator.canShare({ files: [new File([""], "a.jpg", { type: "image/jpeg" })] }));
    } catch (e) { return false; }
  }
  var PICMAX = 20;   /* 渡しすぎると共有シートが開かない端末がある */
  /* AIに渡すときは10枚まで（v133）。受け取れる数はAIのアプリごとに違い、
     多すぎると黙って先頭だけ受け取るアプリもある。そうなると、どの写真が
     渡ったか分からなくなるので、こちらで先に10枚に絞る。続きは選び直して渡す */
  var AIMAX = 10;

  function exportSheet(ex, src, partial) {
    var pics = sortItems(src.filter(function (it) {
      return it.kind === "photo" && it.blobId;
    }));

    sheet('<div class="panel-head"><h3>'
      + (partial ? "選んだ " + src.length + " 件を共有する" : "このフォルダを共有する") + "</h3>"
      + '<button class="iconbtn" id="xClose" aria-label="閉じる"><svg><use href="#i-x"/></svg></button></div>'
      + '<div class="panel-body"><div class="stack">'
      + ((pics.length && canSharePics())
          ? '<button class="rowbtn" id="xPics"><div><b>写真だけ（インスタ・LINEへ）</b>'
            + "<span>写真を1枚ずつ渡します。ZIPだと出てこない相手にも送れます。"
            + (pics.length > PICMAX ? "はじめの " + PICMAX + " 枚" : pics.length + " 枚")
            + "を並び順のまま。</span></div>"
            + '<svg><use href="#i-share"/></svg></button>'
          : "")
      + ((pics.length && canSharePics())
          ? '<button class="rowbtn" id="xAi"><div><b>AIに渡す（写真とメモ）</b>'
            + "<span>写真と、メモの文書（メモ.txt）を一緒に渡します。"
            + (pics.length > AIMAX ? "写真ははじめの " + AIMAX + " 枚。" : "") + "</span></div>"
            + '<svg><use href="#i-share"/></svg></button>'
          : "")
      + '<button class="rowbtn" id="xZip"><div><b>写真とメモ（ZIP）</b>'
      + "<span>写真・動画・録音・書類をまとめて、メモも同梱。相手がフォルポを使っていなくても開けます。</span></div>"
      + '<svg><use href="#i-share"/></svg></button>'
      + '<button class="rowbtn" id="xMd"><div><b>メモだけ（Markdown）</b>'
      + "<span>撮った順に並べた文章。原稿を書くときはこれ。</span></div>"
      + '<svg><use href="#i-share"/></svg></button>'
      + '<button class="rowbtn" id="xPack"><div><b>まるごと（フォルポに読み込める形）</b>'
      + "<span>別の端末のフォルポで「バックアップから戻す」を使うと、このフォルダがそのまま入ります。</span></div>"
      + '<svg><use href="#i-share"/></svg></button>'
      + "</div>"
      + '<div class="hintline" style="margin-top:10px">どれを選んでも、最後に端末の共有シートが開きます。'
      + "<b>メール</b>を選べば、添付された状態で新しいメールが立ち上がります。"
      + "AirDrop・LINE・ファイルアプリも同じところから選べます。</div>"
      + "</div>", "dialog");

    $("xClose").onclick = closeSheet;

    var xp = $("xPics");
    if (xp) xp.onclick = function () {
      var use = pics.slice(0, PICMAX);
      closeSheet();
      progress(5);
      toast("写真を取り出しています…");
      var files = [], i = 0;
      (function next() {
        if (i >= use.length) {
          progress(96);
          if (!files.length) { progress(100); toast("写真を取り出せませんでした。", true); return; }
          navigator.share({ files: files, title: ex.name }).then(function () {
            progress(100);
            toast("送りました（" + files.length + "枚）");
          }).catch(function (e) {
            progress(100);
            if (!e || e.name !== "AbortError") toast(why(e), true);
          });
          return;
        }
        var it = use[i++];
        progress(5 + Math.round((i / use.length) * 88));
        DB.get("blobs", it.blobId).then(function (r) {
          if (r && r.blob) {
            /* 名前は並び順の番号にする。相手の端末で順に並ぶ */
            var nm = pad2(files.length + 1) + "_" + safeName(ex.name) + "." + extOf(it);
            files.push(new File([r.blob], nm, { type: it.mime || r.blob.type || "image/jpeg" }));
          }
        }).catch(function () {}).then(next);
      })();
    };

    /* AIに渡す（v132）。写真の名前の番号と、メモ.txt の「## 01.」の番号をそろえる。
       Claude などのアプリが、どのメモがどの写真のことか結びつけられるように。
       メモは .txt にする（.md だと共有シートで受け取らない相手がある） */
    var xa = $("xAi");
    if (xa) xa.onclick = function () {
      /* 撮った順に並べて、10枚目の写真までで切る。メモもその分だけ書く。
         渡していない写真のメモまで書くと、AIが写真の無いメモに迷うため */
      var cut = [], nPic = 0, over = false;
      src.slice().sort(function (a, b) { return (a.createdAt || 0) - (b.createdAt || 0); }).forEach(function (it) {
        if (over) return;
        var pic = it.kind === "photo" && it.blobId;
        if (pic && nPic >= AIMAX) { over = true; return; }
        cut.push(it);
        if (pic) nPic++;
      });
      var md = notesMarkdown(ex, cut);
      var use = [];
      md.list.forEach(function (it, n) {
        if (it.kind === "photo" && it.blobId) use.push({ it: it, n: n });
      });
      closeSheet();
      progress(5);
      toast("写真を取り出しています…");
      var files = [], i = 0;
      (function next() {
        if (i >= use.length) {
          progress(96);
          var note = new File([md.text], "メモ.txt", { type: "text/plain" });
          var all = files.concat([note]);
          /* 文書をいっしょに渡せない端末では、写真に文として添える */
          var ok = false;
          try { ok = navigator.canShare({ files: all }); } catch (e) {}
          var data = ok ? { files: all, title: ex.name } : { files: files, title: ex.name, text: md.text };
          navigator.share(data).then(function () {
            progress(100);
            toast(over
              ? "写真 " + files.length + "枚とメモを渡しました（選んだ " + pics.length + "枚のうち、はじめの" + AIMAX + "枚）"
              : "渡しました（写真 " + files.length + "枚とメモ）");
          }).catch(function (e) {
            progress(100);
            if (!e || e.name !== "AbortError") toast(why(e), true);
          });
          return;
        }
        var u = use[i++];
        progress(5 + Math.round((i / use.length) * 88));
        DB.get("blobs", u.it.blobId).then(function (r) {
          if (r && r.blob) {
            files.push(new File([r.blob], pad2(u.n + 1) + "." + extOf(u.it), { type: u.it.mime || r.blob.type || "image/jpeg" }));
          }
        }).catch(function () {}).then(next);
      })();
    };

    $("xPack").onclick = function () {
      closeSheet();
      makeBackup(function (x) { return x.id === ex.id; },
                 function (it) { return it.exId === ex.id; })
        .then(function (zip) {
          return handOver(zip, "v1_" + safeName(ex.name) + "_まるごと.zip").then(function (how) {
            progress(100);
            if (how !== "cancel") toast("送りました（" + mb(zip.size) + "）");
          });
        }).catch(function (e) { progress(100); toast(why(e), true); });
    };

    $("xMd").onclick = function () {
      var md = notesMarkdown(ex, src);
      var nm = "v1_" + safeName(ex.name) + "_メモ.md";
      handOver(new Blob([md.text], { type: "text/markdown" }), nm).then(function (how) {
        closeSheet();
        if (how !== "cancel") toast("書き出しました");
      }).catch(function (e) { toast(why(e), true); });
    };

    $("xZip").onclick = function () {
      var md = notesMarkdown(ex, src);
      closeSheet();
      progress(5);
      toast("まとめています…");
      var entries = [{ name: "メモ.md", u8: new TextEncoder().encode(md.text), date: new Date() }];
      var jobs = [], seen = {};

      var folder = safeName(ex.name);
      md.list.forEach(function (it, n) {
        if (!it.blobId) return;
        var ext = extOf(it);
        var head = (it.memo || "").split("\n")[0].slice(0, 24);
        /* 書類は元のファイル名を残す。相手が中身を推し量れるように */
        var nm = (it.kind === "file" && it.name)
          ? folder + "/" + pad2(n + 1) + "_" + safeName(it.name.replace(/\.[^.]+$/, "")) + "." + ext
          : folder + "/" + pad2(n + 1) + (head ? "_" + safeName(head) : "") + "." + ext;
        while (seen[nm]) nm = nm.replace(/(\.\w+)$/, "_" + Math.floor(Math.random() * 99) + "$1");
        seen[nm] = 1;
        jobs.push({ name: nm, blobId: it.blobId, date: new Date(it.createdAt || Date.now()) });
      });

      var i = 0;
      (function next() {
        if (i >= jobs.length) {
          progress(92);
          try {
            var zip = zipWrite(entries);
            handOver(zip, "v1_" + safeName(ex.name) + "_写真とメモ.zip").then(function (how) {
              progress(100);
              if (how !== "cancel") toast("書き出しました（" + mb(zip.size) + "）");
            }).catch(function (e) { progress(100); toast(why(e), true); });
          } catch (e) { progress(100); toast(why(e), true); }
          return;
        }
        var j = jobs[i++];
        progress(5 + Math.round((i / jobs.length) * 85));
        DB.get("blobs", j.blobId).then(function (r) {
          if (r && r.blob) return r.blob.arrayBuffer().then(function (ab) {
            entries.push({ name: j.name, u8: new Uint8Array(ab), date: j.date });
          });
        }).catch(function () {}).then(next);
      })();
    };
  }


  /* ============================================================
     チームで使う（つなぎの確認）
     ------------------------------------------------------------
     いまは「つながるかどうか」だけを見る画面。
     ここが通らないと先へ進めないので、同期を組む前に
     実機で確かめられるようにしてある。
     ============================================================ */
  /* この端末の呼び名。アップロードしたものを見分けるために使う */
  function deviceName() {
    var n = (recall("devname") || "").trim();
    if (n) return n;
    var u = navigator.userAgent || "";
    if (/iPhone/.test(u)) return "iPhone";
    if (/iPad/.test(u)) return "iPad";
    if (/Android/.test(u)) return "Android";
    if (/Macintosh|Mac OS/.test(u)) return "Mac";
    if (/Windows/.test(u)) return "Windows";
    return "この端末";
  }
  function bundleName(dev) { return ROOT_NAME + "_まるごと_" + safeName(dev || deviceName()) + ".zip"; }
  /* 前の名前で作ったセーブデータも、一覧に出し続ける。
     出さないと、名前を変えた日に今までの保存が消えたように見える */
  var BUNDLE_RE = new RegExp("^(" + ROOT_NAME + "|" + OLD_ROOT + ")_まるごと_.*\\.zip$");
  function bundleWho(name) {
    return String(name).replace(new RegExp("^(" + ROOT_NAME + "|" + OLD_ROOT + ")_まるごと_"), "")
      .replace(/\.zip$/, "");
  }



  /* ============================================================
     変わったものだけ送る（自動でそろえる・第2段階）
     ------------------------------------------------------------
     まるごとZIPは「セーブデータ」として残し、こちらを普段づかいにする。
     ドライブの中はこうなる。

       フォルポ/
         Folpo_まるごと_端末名.zip   ← 手で作るセーブデータ
         同期/
           端末の札.json             ← その端末が知っていること（記録だけ）
           中身/
             blobの番号              ← 写真・録音・書類の実体。1件1ファイル

     記録は軽いので毎回まるごと置き替える。重いのは写真で、
     こちらは一度上げたら中身が変わらないから、
     ドライブに無いものだけを上げる。これが「変わったものだけ」の中身。

     端末ごとに別のファイルに書くので、二台が同時に送ってもぶつからない。
     突き合わせは、降ろすとき（第3段階）にやる。
     ============================================================ */
  /* 自動で走っているときは、途中経過を出さない。
     何もしていないのに画面がしゃべり出すと落ち着かない。
     ただし、うまくいかなかったときだけは必ず出す */
  var quietSync = false, syncing = false;
  /* 最後にしくじった時刻。しばらくは裏から呼ばれても走らない */
  /* いま何をしているか。押しても何も起きないように見えるのを防ぐため、
     走っている最中でも、そのときの様子を言えるようにしておく */
  var syncSince = 0, syncStep = "";
  function step(t) { syncStep = t; stoast(t); }
  function stoast(t, bad) { if (bad || !quietSync) toast(t, bad); }

  /* まだ送っていないものがあるか。書き込みのたびに立つ。
     ここを頭の中だけで持っていると、閉じたときに忘れてしまう。
     パソコンで写真を足してから閉じ、5分以内に開き直すと、
     「間が空いていない」と見なされて、そのまま送られずに残っていた。
     端末に書いておけば、開き直しても覚えている */
  var unsent = recall("unsent") === "1";
  /* 最後に何かを書いた時刻。同期の最中に書いたものを
     「送り終わった」と数えてしまわないために要る */
  var touchAt = 0;
  function markUnsent(on) {
    unsent = !!on;
    remember("unsent", on ? "1" : "");
    paintSync();
  }
  /* 書いたら「未送信あり」にするだけ。送るのは「同期する」を押したとき（v130） */
  function touched() {
    touchAt = Date.now();
    /* 書いた回数。送るものがあるかは、時刻ではなくこれで見る（v130）。
       時刻で見ていたころは、時計が遅れている端末が「もう送ってある」と思い込み、
       直したものを送らずにいた */
    remember("wrote", String(Number(recall("wrote") || 0) + 1));
    markUnsent(true);
  }

  var syncRooms = null;   /* 置き場の番号。一度引いたら使い回す */

  /* 「ここまで送った」「ここまで読んだ」の控えを全部忘れる。
     置き場が変わったときに呼ぶ。新しい置き場には何も無いので、
     控えを信じると、送ったつもりのものが誰にも届かない */
  function forgetSync() {
    remember("sentWrote", "");
    remember("sentAt", "");
    /* 見た目の指紋も忘れる。新しい置き場には、まだ何も置いていない */
    remember("sentMark", "");
    /* 新しい置き場には写真も無い。上げ終わった印も捨てる */
    remember("sentAll", "");
    remember("sweptAt", "0");
    try {
      var kill = [];
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k && k.indexOf("expo.seen:") === 0) kill.push(k);
      }
      kill.forEach(function (k) { localStorage.removeItem(k); });
    } catch (e) {}
  }
  function placeChanged() {
    syncRooms = null;
    forgetSync();
  }
  /* 同じ名前のフォルダが二つできてしまっていることがある。
     書くのはいちばん古い一つだけ。読むときは全部見る。
     片方に取り残されたものが、ずっと見えないままにならないように */
  function roomsOf(parentId, name) {
    return Shelf.rooms(parentId, name).then(function (ids) {
      if (ids.length) return ids;
      return Shelf.room(parentId, name).then(function (id) { return [id]; });
    });
  }
  function syncPlace() {
    if (syncRooms) return Promise.resolve(syncRooms);
    return Shelf.root().then(function (root) {
      return roomsOf(root, "同期").then(function (syncs) {
        /* 「中身」は、どの「同期」の下にもあり得る */
        return Promise.all(syncs.map(function (s) { return Shelf.rooms(s, "中身"); })).then(function (lists) {
          var parts = [];
          lists.forEach(function (l) { l.forEach(function (id) { parts.push(id); }); });
          if (parts.length) return parts;
          return Shelf.room(syncs[0], "中身").then(function (id) { return [id]; });
        }).then(function (parts) {
          syncRooms = { root: root, sync: syncs[0], parts: parts[0],
                        syncs: syncs, partsAll: parts };
          return syncRooms;
        });
      });
    });
  }
  function myIndexName() { return devId() + ".json"; }

  /* 置き場を調べる。片方だけそろわないときに、二台が同じところを
     見ているのかどうかを、その場で確かめられるようにしておく。
     ここが食い違っていれば、原因はまず置き場 */
  function probePlace() {
    var out = { roots: 0, root: "", rooms: 1, bins: 1, parts: 0, devs: [] };
    return hush(function () {
      return Shelf.roots().then(function (files) {
        out.roots = files.length;
        return syncPlace();
      }).then(function (p) {
        out.root = p.root;
        out.rooms = p.syncs.length;
        out.bins = p.partsAll.length;
        return Shelf.listMany(p.syncs).then(function (rows) {
          out.devs = rows.filter(function (f) { return /\.json$/.test(f.name); })
            .map(function (f) {
              return { dev: f.name.replace(/\.json$/, ""), at: f.at, size: f.size, fileId: f.fileId };
            }).sort(function (a, b) { return b.at - a.at; });
          return Shelf.listMany(p.partsAll);
        });
      }).then(function (rows) {
        out.parts = rows.length;
        var have = {};
        rows.forEach(function (f) { have[f.name] = 1; });
        /* それぞれの端末が「いまのアイコン」として書いている絵と、その実物があるか */
        var i = 0;
        return (function next() {
          if (i >= out.devs.length) {
            /* 置き場に無いものが、この端末の中にはあるか */
            return DB.keys("blobs").then(function (keys) {
              var box = {};
              keys.forEach(function (k) { box[k] = 1; });
              out.devs.forEach(function (d) { (d.miss || []).forEach(function (m) { m.here = !!box[m.id]; }); });
              return out;
            }, function () { return out; });
          }
          var d = out.devs[i++];
          return Shelf.get(d.fileId).then(function (b) { return b.text(); }).then(function (t) {
            var ix = JSON.parse(t);
            d.face = ix.face || ""; d.faceAt = Number(ix.faceAt || 0);
            d.faceHere = !d.face || !!have[d.face];
            /* この目録が指している写真のうち、置き場に無いもの。どのフォルダの何かまで */
            var exName = {};
            (ix.exhibitions || []).forEach(function (e) { exName[e.id] = e.name || ""; });
            d.miss = [];
            (ix.items || []).forEach(function (it) {
              [it.blobId, it.thumbId, it.origId].forEach(function (id, n) {
                if (!id || have[id] || (n === 1 && id === it.blobId)) return;
                d.miss.push({ id: id, kind: kindName(it.kind) + (n === 1 ? "の小さい絵" : n === 2 ? "の元の絵" : ""),
                  ex: exName[it.exId] || "", at: it.createdAt || 0, here: false });
              });
            });
          }).catch(function () {}).then(next);
        })();
      });
    });
  }

  /* 端末の番号と呼び名の対応。受け取ったときに書き足していく。
     ドライブのファイル名は番号なので、これが無いと誰のものか分からない */
  function devNames() {
    try { return JSON.parse(recall("devnames") || "{}") || {}; } catch (e) { return {}; }
  }
  function noteDevName(id, name) {
    if (!id || !name) return;
    var m = devNames();
    if (m[id] === name) return;
    m[id] = name;
    try { remember("devnames", JSON.stringify(m)); } catch (e) {}
  }

  /* この端末が持っている記録。写真そのものは入らない */
  function myRecords() {
    return Promise.all([DB.all("exhibitions"), DB.all("items"),
      DB.all("templates"), DB.all("boards"), DB.all("gone")]).then(function (r) {
      return { exhibitions: r[0] || [], items: r[1] || [], templates: r[2] || [],
               boards: r[3] || [], gone: r[4] || [] };
    });
  }

  /* 記録が指している、写真・録音・書類の番号 */
  function partIds(items) {
    var seen = {}, out = [];
    (items || []).forEach(function (it) {
      [it.blobId, it.thumbId, it.origId].forEach(function (id) {
        if (id && !seen[id]) { seen[id] = 1; out.push(id); }
      });
    });
    return out;
  }

  /* 写真まで含めて、ぜんぶ向こうに在ると分かった印。
     次に開いたとき、置き場を数えにいかずに済ませるために控える */
  function allSent(w) {
    remember("sentAll", String(w));
    remember("sweptAt", String(Date.now()));
  }
  /* 念のため数え直す間隔。誰かがドライブから手で消していても、
     ここで気づける */
  var SWEEP_GAP = 24 * 60 * 60 * 1000;

  /* 送り終えた版に印をつける。次にその記録を直したら、新しい版の札を付け、
     送った版を hist に残す。印の前に直したぶん（まだ送っていない版）は、
     同じ札のまま上書きしてよい。誰にも見せていないので */
  function sealSent(rec) {
    var me = devId(), top = Number(recall("vsealed") || 0);
    ["exhibitions", "items", "templates", "boards", "gone"].forEach(function (k) {
      (rec[k] || []).forEach(function (x) {
        var p = verNo(x && x.ver);
        if (p && p.dev === me && p.n > top) top = p.n;
      });
    });
    remember("vsealed", String(top));
  }

  function sendChanges() {
    var place = null, rec = null, need = [], sent = 0, changed = false, mark = "", wrote = "0";
    progress(4);
    step("ドライブに接続しています…");
    return syncPlace().then(function (p) {
      place = p;
      return myRecords();
    }).then(function (r) {
      rec = r;
      /* 記録が変わったか。書いた回数（wrote）が、前に送ったときと違えば変わっている。
         見た目と丸の絵は、前に送ったものとの食い違いで見る（lookMark） */
      wrote = String(Number(recall("wrote") || 0));
      var now = wrote;
      mark = lookMark();
      changed = wrote !== recall("sentWrote") || mark !== recall("sentMark");
      /* 前に「ぜんぶ上げ終わった」と分かっていて、そこから何も
         変えていないなら、写真置き場を数えにいく必要すらない。
         開くたびに何百件もの一覧を引かないで済む */
      if (!changed && recall("sentAll") === String(now)
          && Date.now() - Number(recall("sweptAt") || 0) < SWEEP_GAP) {
        return "skip";
      }
      progress(8);
      return Shelf.listMany(place.partsAll);
    }).then(function (rows) {
      if (rows === "skip") return "same";
      var there = {};
      rows.forEach(function (f) { there[f.name] = 1; });
      /* 見た目に使う画像も、写真と同じ置き場へ。
         これが無いと、設定だけ届いて背景やアイコンが出ない */
      /* 見た目の絵（アイコン・背景）は小さいので、写真より先に上げる。
         写真が何十枚もあると、上げ終わる前にほかの端末が取りにきて、
         絵だけ間に合わないことがあった */
      var want = skinIds(readPrefs()).slice();
      partIds(rec.items).forEach(function (id) {
        if (want.indexOf(id) < 0) want.push(id);
      });
      need = want.filter(function (id) { return !there[id]; });
      if (!changed && !need.length) { allSent(wrote); return "same"; }

      /* 記録を先に置き、写真はあとから送る。
         写真が何十枚もあると送り終わるまでに何分もかかる。
         先に写真を送っていたせいで、途中で画面を閉じたり通信が切れたりすると
         記録が一度も置かれず、ほかの端末からはこの端末が
         「まだログインしていない」ように見えていた。
         記録だけなら数十キロなので、まず確実に置いてしまう */
      progress(12);
      step("記録を送っています…");
      var body = JSON.stringify({
        v: 1, dev: devId(), name: deviceName(), at: Date.now(),
        exhibitions: rec.exhibitions, items: rec.items,
        templates: rec.templates, boards: rec.boards, gone: rec.gone,
        /* 見た目は記録に相乗りさせる。毎回いまのものを載せるので、
           置き場が無い・できていない、といった行き違いが起きない */
        look: readPrefs(), lookAt: lookAt(),
        /* アカウントの丸は、ほかの設定とは別に持たせる */
        face: faceNow(), faceAt: faceAt(),
        /* 広告を消したかどうか。これだけは時刻で competition させない。
           買い物なので、どれか一台で買ってあれば全部で消えるのが筋 */
        paid: adFree() ? 1 : 0, paidAt: adAt()
      });
      return Shelf.save(place.sync, myIndexName(),
        new Blob([body], { type: "application/json" })).then(function () {
        sealSent(rec);
        remember("sentAt", String(Date.now()));
        remember("sentWrote", wrote);
        remember("sentMark", mark);
        if (!need.length) { allSent(wrote); return null; }
        step("写真を送っています…（" + need.length + "件）");
        var i = 0;
        return (function next() {
          if (i >= need.length) return Promise.resolve(null);
          var id = need[i++];
          progress(16 + Math.round((i / need.length) * 30));
          /* 何枚目かを控える。押したときに「止まっていない」と言えるように */
          syncStep = "写真を送っています…（" + i + " / " + need.length + "件）";
          return DB.get("blobs", isSkin(id) ? skinLocal(id) : id).then(function (b) {
            if (!b || !b.blob) return null;
            return Shelf.put(place.parts, id, b.blob).then(function () { sent++; });
          }).catch(function () { return null; }).then(next);
        })().then(function () {
          /* 1枚も取りこぼさずに上げ切ったときだけ、印をつける。
             落ちた分があるなら、次もちゃんと数え直す */
          if (sent === need.length) allSent(wrote);
        });
      });
    }).then(function (how) {
      if (how === "same") return { same: true, sent: 0 };
      return { same: false, sent: sent };
    });
  }

  /* ============================================================
     向こうの変わりを降ろす（第3段階）と、消えたものを合わせる（第4段階）
     ------------------------------------------------------------
     突き合わせの決まり（v130 で時刻から版の札に替えた）。

       ・同じものが両方にあるなら、相手の版をもとに直したほうを採る
       ・両方で別々に直していたら（ぶつかった）、黙って上書きしない。
         こちらはそのまま残し、相手の版を「ぶつかり」として控えて、本人に選んでもらう
       ・「消した」は、消した版より新しく直されていなければ、消えたままにする。
         消したあとで別の端末が直していたら、それもぶつかりとして聞く

     前は「あとで触ったほうを採る」だった。端末の時計がずれていると
     古いほうが勝つことがあり、両方で直すと片方が黙って消えていた。
     ============================================================ */
  var SYNCED = ["exhibitions", "items", "templates", "boards"];

  /* 画面の持ちものを、いまのデータベースから作り直す */
  function reloadAll() {
    curEx = null; screen = "shelf"; curCat = "all";
    return Promise.all([DB.all("exhibitions"), DB.all("templates"), DB.all("boards")]).then(function (r) {
      exs = r[0].sort(function (a, b) { return String(b.date || "").localeCompare(String(a.date || "")); });
      takeTemplates(r[1]);
      boards = r[2] || [];
      remember("ex", "");
      return DB.all("items");
    }).then(function (all) { browseAll = all; }, function () { browseAll = []; })
      .then(function () { return goShelf(); });
  }

  /* 届いた記録を、いまの中身に合わせる。写真の取り寄せまでやる */
  function applyIndexes(list, place) {
    var out = { add: 0, upd: 0, del: 0, got: 0, miss: 0 };
    var mine = {}, kept = null;

    /* 見た目は、このアカウントの中でいちばん最後に変えたものに合わせる。
       どちらの端末が偉いということはない。時刻だけで決める */
    var bestAt = lookAt(), bestLook = null, bestDev = devId();
    var faceBest = faceAt(), faceWin = null, faceCands = [], faceDev = "";
    /* 広告：いちばん最後に消した・戻した端末に合わせる。
       同じ時刻なら「消してある」ほうを採る（買った人を裏切らない） */
    var payAt = adAt(), payWin = adFree() ? 1 : 0;
    list.forEach(function (ix) {
      var at = Number(ix.lookAt || 0);
      /* 時刻が同じときは、端末の札で決める。どちらが偉いかではなく、
         「どの端末から見ても同じ答えになる」ことが大事。
         決着をつけないと、二台とも「いちばん古い印（1）」のまま、
         違う見た目で永久にすれ違う。実際そうなっていた */
      if (at > bestAt || (at === bestAt && at > 0 && String(ix.dev || "") < bestDev)) {
        bestAt = at; bestDev = String(ix.dev || "");
        bestLook = ix.look || null;
      }
      /* 丸の絵は別勘定。「絵を消した」も新しければ伝わるので、
         無い（""）ことも答えのうちとして持っておく */
      var fat = Number(ix.faceAt || 0);
      if (fat) faceCands.push({ f: ix.face || "", at: fat, dev: String(ix.dev || "") });
      if (fat > faceBest) {
        faceBest = fat;
        faceWin = ix.face || "";
        faceDev = String(ix.dev || "");
      } else if (fat === faceBest && fat > 0 && (ix.face || "") && !faceNow() && !faceWin) {
        /* 同じ時刻なら、絵を持っているほうを採る。
           こちらが空のまま、すれ違い続けるのを防ぐ */
        faceWin = ix.face;
      }
      var pAt = Number(ix.paidAt || 0), pv = Number(ix.paid || 0) ? 1 : 0;
      if (pAt > payAt || (pAt === payAt && pv && !payWin)) { payAt = pAt; payWin = pv; }
    });
    var clashes = [];
    return Promise.all([myRecords(), DB.all("clash")]).then(function (r0) {
      var here = r0[0], oldClash = r0[1] || [];
      SYNCED.forEach(function (st) {
        mine[st] = {};
        (here[st] || []).forEach(function (r) { mine[st][r.id] = r; });
      });

      /* 「消した」。こちらのものと、向こうのもの（同じものは1つに）を分けて持つ */
      var myTomb = {}, theirTomb = {};
      (here.gone || []).forEach(function (g) {
        if (g && g.store && g.rid) myTomb[g.store + "/" + g.rid] = g;
      });
      list.forEach(function (ix) {
        (ix.gone || []).forEach(function (g) {
          if (!g || !g.store || !g.rid) return;
          var k = g.store + "/" + g.rid;
          /* 版の札のあるほうを採る。どちらも同じ「消した」なので、決め方は何でもよい */
          if (!theirTomb[k] || (!theirTomb[k].ver && g.ver)) theirTomb[k] = g;
        });
      });

      var puts = [], kills = [], tombs = [], unTomb = [];
      function clash(st, rid, cur, r, ix, tomb) {
        clashes.push({ id: st + "/" + rid, store: st, rid: rid,
          mine: cur || null, theirs: r || null, tomb: tomb || null,
          dev: (ix && ix.dev) || (tomb && tomb.upBy) || "", devName: (ix && ix.name) || "", at: Date.now() });
      }
      function ixOf(dev) {
        for (var i = 0; i < list.length; i++) if (list[i].dev === dev) return list[i];
        return null;
      }

      /* 1. 向こうの記録。新しいほうを採る。両方で直していたら、ぶつかりとして控える */
      list.forEach(function (ix) {
        SYNCED.forEach(function (st) {
          (ix[st] || []).forEach(function (r) {
            if (!r || !r.id) return;
            var k = st + "/" + r.id, cur = mine[st][r.id];
            if (!cur) {
              var t = myTomb[k] || theirTomb[k];
              if (t) {
                var tv = tombVs(t, r);
                if (tv === "dead") return;
                /* こちらで消したものを、向こうで直していた。黙って消さずに聞く */
                if (tv === "clash" && t === myTomb[k]) { clash(st, r.id, null, r, ix, t); return; }
                /* 消したあとで直してある。戻す（「消した」は片づける） */
                if (myTomb[k]) { unTomb.push(["gone", k]); delete myTomb[k]; }
              }
              mine[st][r.id] = r; puts.push([st, r]); out.add++;
              return;
            }
            var c = compareVer(cur, r);
            if (c === "theirs") { mine[st][r.id] = r; puts.push([st, r]); out.upd++; }
            else if (c === "clash") clash(st, r.id, cur, r, ix);
          });
        });
      });

      /* 2. 向こうで消されたもの */
      Object.keys(theirTomb).forEach(function (k) {
        var g = theirTomb[k], cur = mine[g.store] && mine[g.store][g.rid];
        if (!cur) {
          /* こちらにも無い。「消した」を写して、ほかの端末にも伝わるようにする */
          if (!myTomb[k]) { tombs.push(g); myTomb[k] = g; }
          return;
        }
        var tv = tombVs(g, cur);
        if (tv === "alive") return;
        /* 向こうで消したものを、こちらで直していた。黙って消さずに聞く */
        if (tv === "clash") { clash(g.store, g.rid, cur, null, ixOf(g.upBy), g); return; }
        kills.push([g.store, g.rid]); tombs.push(g);
        delete mine[g.store][g.rid];
        out.del++;
      });

      /* 3. 前に控えたぶつかりのうち、もう片がついたもの（相手が選んで送ってきた等）は外す */
      var fresh = {};
      clashes.forEach(function (c) { fresh[c.id] = 1; });
      var dropClash = oldClash.filter(function (c) {
        if (fresh[c.id]) return false;
        var now = mine[c.store] && mine[c.store][c.rid];
        if (c.theirs) return !!now && (verOf(now) === verOf(c.theirs) || histOf(now).indexOf(verOf(c.theirs)) >= 0);
        /* 向こうが消していたもの：こちらからも消えたか、消したことを知ったうえで残したなら片がついた */
        return !now || (c.tomb && histOf(now).indexOf(c.tomb.ver) >= 0);
      }).map(function (c) { return ["clash", c.id]; });
      out.clash = clashes.length;

      kept = Object.keys(mine.items).map(function (k) { return mine.items[k]; });
      progress(70);
      return DB.putManyRaw(puts.concat(tombs.map(function (g) { return ["gone", g]; }))
          .concat(clashes.map(function (c) { return ["clash", c]; })))
        .then(function () {
          var drop = kills.concat(unTomb).concat(dropClash);
          return drop.length ? DB.dropRaw(drop, []) : null;
        });
      /* 消えた記録が指していた写真は、ここでは消さない。
         同期の前に取った控えが指している間は残し、戻せるようにする（trimSnaps で片づける） */
    }).then(function () {
      /* 丸の絵の勝ち札が、置き場に実物の無い絵を指していないか先に見る。
         入れ直す前の端末の目録などが残っていると、取りに行っては失敗し続け、
         どの端末の絵にもそろわないまま止まってしまう */
      if (!faceWin || !isSkin(faceWin)) return null;
      if (skinVerOf(faceWin) && skinVer("me") === skinVerOf(faceWin)) return null;
      return Shelf.listMany(place.partsAll).then(function (rows) {
        var have = {};
        rows.forEach(function (f) { have[f.name] = 1; });
        if (have[faceWin]) return;
        /* 上げている途中かもしれない。こちらより新しいのに実物がまだ無い絵を
           指している目録は、どれも「読んだ」にせず、次にまた見る */
        out.faceWait = {};
        faceCands.forEach(function (c) {
          if (c.at > faceAt() && c.f && !have[c.f]) out.faceWait[c.dev] = 1;
        });
        var alt = faceCands.filter(function (c) {
          return c.at > faceAt() && (c.f === "" ? false : !!have[c.f]);
        }).sort(function (a, b) { return b.at - a.at; })[0];
        if (alt) { faceWin = alt.f; faceBest = alt.at; } else { faceWin = null; }
      }).catch(function () {});
    }).then(function () {
      progress(74);
      /* 4. 足りない写真・録音・書類を取り寄せる。ぶつかった相手側の写真も
         （「あちらを残す」を選んだときに、写真が無いと困るため） */
      var theirsItems = clashes.filter(function (c) { return c.store === "items" && c.theirs; })
        .map(function (c) { return c.theirs; });
      var want = partIds(kept.concat(theirsItems));
      lookSkinIds(bestLook || readPrefs()).forEach(function (id) {
        if (want.indexOf(id) < 0) want.push(id);
      });
      /* 丸の絵は最後に。見た目の画像より後に書くので、必ずこちらが残る */
      if (faceWin && want.indexOf(faceWin) < 0) want.push(faceWin);
      return DB.keys("blobs").then(function (have) {
        var box = {};
        have.forEach(function (k) { box[k] = 1; });
        return want.filter(function (id) {
          if (isSkin(id)) {
            /* 番号付きの絵は、手元の番号と違えば取りにいく */
            var v = skinVerOf(id);
            if (!box[skinLocal(id)]) return true;
            return !!v && skinVer(skinLocal(id).slice(5)) !== v;
          }
          return !box[id];
        });
      });
    }).then(function (need) {
      if (!need.length) return null;
      step("写真を取り寄せています…（" + need.length + "件）");
      /* 名前から番号を引けるようにしておく。1件ずつ探すと何度も往復する */
      var type = {};
      kept.concat(clashes.filter(function (c) { return c.store === "items" && c.theirs; })
        .map(function (c) { return c.theirs; })).forEach(function (it) {
        if (it.blobId) type[it.blobId] = it.mime || "application/octet-stream";
        /* 古い動画は表紙と本体が同じ番号。本体を JPEG と思い込まないように */
        if (it.thumbId && it.thumbId !== it.blobId) type[it.thumbId] = "image/jpeg";
        if (it.origId) type[it.origId] = it.mime || "application/octet-stream";
      });
      lookSkinIds(bestLook || readPrefs()).forEach(function (id) { type[id] = "image/jpeg"; });
      if (faceWin) type[faceWin] = "image/jpeg";
      return Shelf.listMany(place.partsAll).then(function (rows) {
        var at = {};
        rows.forEach(function (f) { at[f.name] = f.fileId; });
        var i = 0;
        return (function next() {
          if (i >= need.length) return Promise.resolve(null);
          var id = need[i++];
          progress(74 + Math.round((i / need.length) * 22));
          syncStep = "写真を取り寄せています…（" + i + " / " + need.length + "件）";
          /* 向こうがまだ写真を上げ終わっていないことがある。
             数えておいて、あとでもう一度降ろしにくる */
          if (!at[id]) { out.miss++; return Promise.resolve().then(next); }
          return Shelf.get(at[id]).then(function (b) {
            var key = isSkin(id) ? skinLocal(id) : id;
            return DB.putRaw("blobs", { id: key, blob: new Blob([b], { type: type[id] || b.type }) }).then(function () {
              /* 取ってきた絵の番号を控える。次からは同じ番号なら取りにいかない */
              if (isSkin(id)) remember("skinv_" + key.slice(5), skinVerOf(id));
            });
          }).then(function () { out.got++; })
            .catch(function () { out.miss++; }).then(next);
        })();
      });
    }).then(function () {
      if (!bestLook) return null;
      out.look = 1;
      remember("lookAt", String(bestAt));
      return applyPrefs(bestLook);
    }).then(function () {
      /* 丸の絵。向こうのほうが新しければ、入れ替える。
         向こうが「消した」なら、こちらも消す。
         こうしないと、絵のある端末と無い端末がすれ違ったまま
         いつまでも別々の顔でいることになる */
      if (faceWin === null) return null;
      if (!faceWin) {
        /* 向こうが「絵をやめた」。こちらも合わせる */
        remember("faceAt", String(faceBest));
        if (!SKIN.me) return null;
        return DB.del("blobs", "skin_me").catch(function () {}).then(function () {
          remember("skinv_me", "");
          try { URL.revokeObjectURL(SKIN.me); } catch (e) {}
          SKIN.me = "";
          applySkin();
        });
      }
      /* 絵を採るのは、実物が届いているときだけ。
         届いていないのに印だけ進めると、次からは「もう新しい」と
         見なして二度と取りにいかず、丸が空のまま固まってしまう */
      return DB.get("blobs", skinLocal(faceWin)).then(function (r) {
        if (!r || !r.blob) return null;
        /* 番号付きなら、その番号の絵が届いているときだけ。古い絵のまま印を進めない */
        if (skinVerOf(faceWin) && skinVer("me") !== skinVerOf(faceWin)) return null;
        out.look = 1;
        remember("faceAt", String(faceBest));
        return loadSkin();
      }, function () { return null; });
    }).then(function () {
      /* 広告。向こうのほうが新しければ合わせる */
      if ((payWin ? 1 : 0) !== (adFree() ? 1 : 0)) {
        out.look = 1;
        remember("adfree", payWin ? "1" : "0");
        applyLook(); paintAd();
      }
      if (payAt > adAt()) remember("adAt", String(payAt));
      /* 写したぶんを控え直す。控えないと、次に見にいったときに
         「この端末で変えた」と見なして、送り返してしまう */
      remember("looksnap", JSON.stringify(readPrefs()));
      /* 受け取ってそろえただけなら、送り直さない。
         新しいほうはもう向こうが置いてある */
      if (out.look) remember("sentMark", lookMark());
      return out;
    });
  }

  /* 重なった自分の記録を片づける。
     ドライブは同じ名前のファイルを何個でも置けるので、置き換えに
     失敗した回数ぶん、古い記録が溜まっていく。溜まっても自分のぶんは
     読み飛ばすので実害は小さいが、ドライブが散らかる。
     消すのはこの端末自身の古い記録だけ。ほかの端末のものには触らない。
     残すのは「いちばん先に作られたもの」。Shelf.find が作られた順の
     先頭を返すので、次に書き込まれるのもそれになる。
     ここで新しいほうを残すと、さっき送ったばかりの記録を捨ててしまう */
  function sweepMine(rows, mine) {
    var ours = (rows || []).filter(function (f) { return f.name === mine; });
    if (ours.length < 2) return Promise.resolve(0);
    /* 残すのは「いちばん最近書いたもの」。
       前は「いちばん古く作ったもの」を残していた。「同期」フォルダが二つあり、
       自分の記録が二つめのほうで先に作られていると、送るたびに一つめへ書いた
       新しい記録を、取り込むたびに自分で消していた。ほかの端末からは
       古い記録しか見えず、写真もアイコンも届かなくなっていた */
    ours.sort(function (a, b) { return (b.at || 0) - (a.at || 0) || (b.madeAt || 0) - (a.madeAt || 0); });
    var old = ours.slice(1), n = 0, i = 0;
    return (function next() {
      if (i >= old.length) return Promise.resolve(n);
      var f = old[i++];
      /* 1つ消せなくても、残りは続ける。次の同期でまた拾う */
      return Shelf.drop(f.fileId).then(function () { n++; }, function () {}).then(next);
    })();
  }

  function takeChanges() {
    var place = null, mine = myIndexName(), fresh = [], swept = 0;
    progress(50);
    return syncPlace().then(function (p) {
      place = p;
      return Shelf.listMany(p.syncs);
    }).then(function (rows) {
      return sweepMine(rows, mine).then(function (n) { swept = n; return rows; });
    }).then(function (rows) {
      var others = rows.filter(function (f) {
        if (!/\.json$/.test(f.name) || f.name === mine) return false;
        /* 前に見たときから変わっていなければ、降ろす必要がない。
           見張りを増やしても通信が増えないのは、これのおかげ */
        return f.at > Number(recall("seen:" + f.name) || 0);
      });
      if (!others.length) return null;   /* 片づけた数は、下で足す */
      fresh = others;
      progress(56);
      step("ほかの端末の記録を読んでいます…（" + others.length + "台）");
      var box = [], i = 0;
      return (function next() {
        if (i >= others.length) return Promise.resolve(box);
        var f = others[i++];
        progress(56 + Math.round((i / others.length) * 10));
        return Shelf.get(f.fileId).then(function (b) { return b.text(); })
          .then(function (t) {
            try {
              var ix = JSON.parse(t);
              box.push(ix);
              noteDevName(ix.dev, ix.name);
            } catch (e) {}
          })
          .catch(function () {}).then(next);
      })();
    }).then(function (box) {
      if (!box || !box.length) return "none";
      return applyIndexes(box, place);
    }).then(function (out) {
      if (out === "none") return { none: true, add: 0, upd: 0, del: 0, got: 0, miss: 0, swept: swept };
      out.swept = swept;
      remember("tookAt", String(Date.now()));
      /* ここまで無事に済んでから控える。途中で切れたら、次にまた降ろす。
         写真が1枚でも取り寄せられていないときは控えない。
         控えてしまうと「変わっていない」と見なして二度と降ろしにいかず、
         その写真はずっと出てこないままになる */
      if (!out.miss) fresh.forEach(function (f) {
        if (out.faceWait && out.faceWait[f.name.replace(/\.json$/, "")]) return;
        remember("seen:" + f.name, String(f.at));
      });
      return reloadAll().then(function () { return out; });
    });
  }

  /* ============================================================
     端末の台数（一つのアカウントは3台まで）
     ------------------------------------------------------------
     Drive に「端末の一覧.json」を1つ置く。各端末は同期のたびに
     自分の最終時刻を書く。4台目が現れたら、いちばん長く
     使われていない端末を外す。外された端末は、次に同期したとき
     ログアウトする。60日つながっていない端末は、一覧から消える。
     ※ アプリの中の上限であって、Googleのドライブを直接開けば
       中身は見える。強く止めるにはサーバーが要る。
     ============================================================ */
  var DEVICE_MAX = 3, DEVICE_FILE = "端末の一覧.json";
  var DEVICE_STALE = 60 * 24 * 60 * 60 * 1000;
  var KICKED = "kicked";

  /* joining を立てると、いまログインしたばかりの端末として扱う。
     外されていた端末でも、もう一度ログインすれば戻れる。
     一覧が読めないとき（圏外など）は、止めずに通す */
  function deviceCheck(joining) {
    if (!Shelf.linked()) return Promise.resolve(false);
    var me = devId(), now = Date.now();
    var root = null, doc = { list: [], out: [] };
    return Shelf.root().then(function (id) {
      root = id;
      return Shelf.find(root, DEVICE_FILE);
    }).then(function (f) {
      if (!f) return null;
      return Shelf.get(f.id).then(function (b) { return b.text(); }).then(function (t) {
        try { return JSON.parse(t); } catch (e) { return null; }
      });
    }).then(function (got) {
      if (got) doc = { list: got.list || [], out: got.out || [] };
      if (!joining && doc.out.indexOf(me) >= 0) return KICKED;
      var out = doc.out.filter(function (d) { return d !== me; });
      var before = JSON.stringify(doc.out);
      var others = doc.list.filter(function (x) {
        return x.dev !== me && now - Number(x.seen || 0) < DEVICE_STALE;
      }).sort(function (a, b) { return Number(b.seen || 0) - Number(a.seen || 0); });
      /* 新しいほうから DEVICE_MAX-1 台を残す。残りは外す */
      others.slice(DEVICE_MAX - 1).forEach(function (x) {
        if (out.indexOf(x.dev) < 0) out.push(x.dev);
      });
      var moved = JSON.stringify(out) !== before;
      /* 毎回書くと通信が増えるので、外した・入った・1時間たった、のときだけ書く */
      if (!joining && !moved && now - Number(recall("devSeen") || 0) < 60 * 60 * 1000) return false;
      var list = [{ dev: me, name: deviceName(), seen: now }].concat(others.slice(0, DEVICE_MAX - 1));
      var next = JSON.stringify({ v: 1, list: list, out: out.slice(-10) });
      return Shelf.save(root, DEVICE_FILE, new Blob([next], { type: "application/json" })).then(function () {
        remember("devSeen", String(now));
        return false;
      });
    }).catch(function () { return false; });
  }

  /* 台数の上限で外された。ログアウトして、知らせる */
  function kickedOut() {
    syncing = false; quietSync = false; syncStep = "";
    progress(100); busyMark();
    Shelf.unlink().then(function () {
      if ($("tmSay")) closeSheet();
      paintMe();
      toast("3台までのため、この端末はログアウトしました。", true);
    });
  }

  /* 送ってから受け取る。順番が逆だと、こちらの新しい分が
     向こうの古い記録で上書きされたように見えてしまう。
     終わったあとの知らせは、送りと受けをまとめて1つにする。
     別々に出すと、最後の1つしか目に入らない */
  /* mode は "both"（ふだん）／"up"（送るだけ）／"down"（受け取るだけ）。
     押しボタンは別々にしてある。押した人が「何が起きるか」を
     読まずに分かるように、1つのボタンは1つのことだけをする */
  function syncNow(after, quiet, mode, again) {
    mode = mode || "both";
    /* すでに走っているときに押されたら、黙って帰らない。
       写真の初回送信は何分もかかるので、ここで何も言わないと
       「ボタンが反応しない」ように見える。
       長く居座っているときだけは、作り直して押し直せるようにする */
    if (syncing) {
      if (Date.now() - syncSince < 10 * 60 * 1000) {
        if (!quiet) {
          /* 押した人には、終わったときの知らせも見せる */
          quietSync = false;
          busyMark();
          toast(syncStep ? ("いま同期しています。" + syncStep) : "いま同期しています…");
        }
        return;
      }
      /* 10分以上戻ってこない。途中で見失ったものとして、やり直す */
      syncing = false;
    }
    syncing = true;
    syncSince = Date.now();
    var began = syncSince;
    syncStep = "";
    quietSync = !!quiet;
    busyMark();
    var up = null;
    function fell(e) {
      if (e && e.message === KICKED) { kickedOut(); return; }
      progress(100);
      /* 黙って走っているときに合鍵が取れなかっただけなら、騒がない。
         いまは押したときしか走らないので、ふつうは quiet にならない */
      var mute = quietSync && (e && e.message) === "quiet"
        && Date.now() - Number(recall("syncAt") || 0) < 12 * 60 * 60 * 1000;
      syncing = false; quietSync = false; syncStep = "";
      busyMark();
      /* 404 は「あるはずのものが見つからない」。
         ドライブ側で手で消されたか、置き場が入れ替わったとき。
         覚えている場所を捨てて、一度だけ探し直してやり直す。
         ここで直さないと、開き直すまでずっと同じところでつまずく */
      if (!again && /404/.test((e && e.message) || "")) {
        syncRooms = null;
        remember("driveRoot", "");
        return syncNow(after, quiet, mode, true);
      }
      if (!mute) toast(why(e), true);
    }
    var NONE = { none: true, add: 0, upd: 0, del: 0, got: 0, miss: 0, swept: 0, clash: 0 };
    var down = NONE;
    try {
    /* 取り込む前に、いまの記録の控えを取る（送るだけのときは、こちらは何も変わらないので取らない）。
       取り込んでから送る。ぶつかったものは、こちらの版のまま送るので、相手を上書きしない */
    (mode === "up" ? Promise.resolve() : takeSnap("sync")).then(function () {
      return deviceCheck(false);
    }).then(function (k) {
      if (k === KICKED) throw new Error(KICKED);
      return mode === "up" ? NONE : takeChanges();
    }).then(function (d) {
      down = d;
      return mode === "down" ? { same: true, sent: 0 } : sendChanges();
    }).then(function (a) {
      up = a;
      progress(100);
      remember("syncAt", String(Date.now()));
      var said = [];
      if (up.sent) said.push("写真 " + up.sent + "件を送りました");
      else if (!up.same) said.push("記録を送りました");
      if (down.add) said.push("新しく " + down.add + "件");
      if (down.upd) said.push("直し " + down.upd + "件");
      if (down.del) said.push("消し " + down.del + "件");
      if (down.got) said.push("写真 " + down.got + "件を受け取りました");
      if (down.miss) said.push("写真 " + down.miss + "件はまだ向こうが送り終わっていません");
      if (down.swept) said.push("重なっていた古い記録 " + down.swept + "件を片づけました");
      if (down.look) said.push("見た目をそろえました");
      if (down.clash) said.push("ぶつかり " + down.clash + "件");
      /* 裏で5分おきに回っているときは、何か増えたときだけ知らせる。
         自分の記録を置き直しただけで毎回しゃべられると、うるさい */
      var worth = up.sent || down.add || down.upd || down.del || down.got || down.swept || down.look;
      var nil = mode === "down" ? "もう最新です"
              : mode === "up" ? "もう送ってあります"
              : "もう最新です";
      var did = mode === "down" ? "取り込みました" : mode === "up" ? "送りました" : "同期しました";
      if (!quietSync) toast(said.length ? (did + "（" + said.join(" ・ ") + "）") : nil);
      else if (worth) toast("同期しました（" + said.join(" ・ ") + "）");
      /* 走っている最中に書いたものは、まだ送れていない。
         ここで印を下ろすと、その分が置き去りになる */
      if (touchAt <= began) markUnsent(false);
      /* 合わせ終わってから、見た目の控えを作る。
         まだ誰も置いていないときだけ、この端末のぶんが土台になる */
      seedPrefs();
      seedFace();
      syncing = false; quietSync = false; syncStep = "";
      busyMark();
      /* ぶつかりがあれば、その場で選んでもらう */
      countClash().then(function (rows) {
        if (rows.length && down.clash && !quiet) clashSheet();
        else if (after) after();
      });
    }).catch(fell);
    } catch (e) {
      /* 走り出す前に転んだとき。ここで札を戻さないと、
         二度と押せない体になってしまう */
      fell(e);
    }
  }

  /* ============================================================
     同期は手で押したときだけ（v130）
     ------------------------------------------------------------
     前は、開いたとき・戻ってきたとき・5分おき・書いたあとに、裏で勝手に
     同期していた。裏で走ると、ぶつかったときに本人がその場にいない。
     iPhone のホーム画面アプリでは、裏で Google の合鍵を取り直せず、
     つまずきのもとにもなっていた。いまは「同期する」を押したときだけ走る。
     押すとまず控えを取り、取り込んで、ぶつかりがあれば選んでもらい、送る。
     ============================================================ */

  /* ---------- 同期の前の控え ----------
     記録（フォルダ・写真のメモや項目・クリップボード・テンプレート・「消した」）を
     端末の中に控える。写真そのものは控えない（大きいため）。
     そのかわり、控えが指している写真は、同期で記録が消えても消さずに残す。
     控えは直近3回ぶん。古い控えを捨てるときに、もうどこからも
     指されていない写真を片づける */
  var SNAP_KEEP = 3;
  function takeSnap(why) {
    return myRecords().then(function (r) {
      var now = Date.now();
      return DB.putRaw("snaps", { id: "s" + now, at: now, why: why || "sync", recs: r });
    }).then(trimSnaps);
  }
  function trimSnaps() {
    return Promise.all([DB.all("snaps"), DB.all("items"), DB.all("clash")]).then(function (r) {
      var snaps = (r[0] || []).sort(function (a, b) { return b.at - a.at; });
      var keep = snaps.slice(0, SNAP_KEEP), drop = snaps.slice(SNAP_KEEP);
      if (!drop.length) return null;
      var alive = {};
      partIds(r[1]).forEach(function (id) { alive[id] = 1; });
      keep.forEach(function (s) { partIds((s.recs || {}).items).forEach(function (id) { alive[id] = 1; }); });
      (r[2] || []).forEach(function (c) {
        if (c.store === "items") partIds([c.mine, c.theirs].filter(Boolean)).forEach(function (id) { alive[id] = 1; });
      });
      var pairs = drop.map(function (s) { return ["snaps", s.id]; });
      drop.forEach(function (s) {
        partIds((s.recs || {}).items).forEach(function (id) {
          if (alive[id]) return;
          alive[id] = 1;
          pairs.push(["blobs", id]);
        });
      });
      return DB.dropRaw(pairs, []);
    }).catch(function () {});
  }
  function snapCount(s) {
    var r = s.recs || {};
    return { ex: (r.exhibitions || []).filter(function (x) { return !x.forBoard; }).length, it: (r.items || []).length };
  }
  function snapSheet() {
    DB.all("snaps").then(function (rows) {
      rows = (rows || []).sort(function (a, b) { return b.at - a.at; });
      sheet('<div class="panel-head"><h3>控えから戻す</h3>'
        + '<button class="iconbtn" id="snClose" aria-label="閉じる"><svg><use href="#i-x"/></svg></button></div>'
        + '<div class="panel-body"><div class="stack">'
        + (rows.length ? rows.map(function (s) {
            var n = snapCount(s);
            return '<button class="rowbtn" data-snap="' + esc(s.id) + '"><div><b>' + esc(whenTxt(s.at))
              + (s.why === "restore" ? "（戻す前）" : "（同期の前）") + "</b>"
              + "<span>フォルダ " + n.ex + "・" + n.it + " 件</span></div>"
              + '<svg><use href="#i-back"/></svg></button>';
          }).join("") : '<div class="hintline">まだ控えはありません。</div>')
        + "</div></div>", "dialog");
      $("snClose").onclick = closeSheet;
      Array.prototype.forEach.call(document.querySelectorAll("[data-snap]"), function (b) {
        b.onclick = function () {
          var s = null, id = b.getAttribute("data-snap");
          rows.forEach(function (x) { if (x.id === id) s = x; });
          if (!s) return;
          askYesNo({
            title: whenTxt(s.at) + " に戻す",
            body: "そのあとに足したもの・直したものは、この控えの形に戻ります。戻す前の形も控えに残します。",
            ok: "戻す"
          }, function () { restoreSnap(s); });
        };
      });
    }).catch(function (e) { toast(why(e), true); });
  }
  /* 控えの形に戻す。戻したものは「この端末で直したもの」として新しい版の札を付ける。
     そうしないと、次に同期したとき、ほかの端末の新しいほうに負けて元に戻ってしまう */
  function restoreSnap(s) {
    progress(10);
    takeSnap("restore").then(function () {
      return myRecords();
    }).then(function (here) {
      var puts = [], dels = [], unTomb = [], tomb = {};
      (here.gone || []).forEach(function (g) { tomb[g.id] = g; });
      SYNCED.forEach(function (st) {
        var now = {}, then = {};
        (here[st] || []).forEach(function (r) { now[r.id] = r; });
        ((s.recs || {})[st] || []).forEach(function (r) { then[r.id] = r; });
        Object.keys(now).forEach(function (id) { if (!then[id]) dels.push([st, id]); });
        Object.keys(then).forEach(function (id) {
          var a = then[id], b = now[id];
          if (b && verOf(a) === verOf(b)) return;
          var c = JSON.parse(JSON.stringify(a));
          if (b) {
            /* いまの版を土台に直した、という形にする */
            c.ver = b.ver; c.hist = histOf(b).slice();
            if (!b.ver) { delete c.ver; c.upAt = b.upAt; c.upBy = b.upBy; }
          } else {
            var g = tomb[st + "/" + id];
            if (g) {
              /* 消したことを知ったうえで戻す */
              c.hist = histOf(a).concat(g.ver ? [g.ver] : []).slice(-HIST_MAX);
              unTomb.push(["gone", g.id]);
            }
          }
          puts.push([st, c]);
        });
      });
      progress(50);
      return DB.putMany(puts).then(function () {
        return dels.length ? DB.delMany(dels) : null;
      }).then(function () {
        return unTomb.length ? DB.dropRaw(unTomb, []) : null;
      });
    }).then(function () {
      progress(100);
      closeSheet();
      return reloadAll();
    }).then(function () {
      toast("控えの形に戻しました");
    }).catch(function (e) { progress(100); toast(why(e), true); });
  }

  /* ---------- ぶつかった記録 ---------- */
  var clashN = 0;
  function countClash() {
    return DB.all("clash").then(function (rows) {
      clashN = (rows || []).length;
      paintSync();
      return rows || [];
    }, function () { return []; });
  }
  function clashKind(st) {
    return st === "items" ? "写真・メモ" : st === "exhibitions" ? "フォルダ"
      : st === "boards" ? "クリップボード" : "テンプレート";
  }
  /* くらべるための短い中身 */
  function clashSay(st, r) {
    if (!r) return "<i>消しました</i>";
    var bits = [];
    if (st === "items") {
      var ex = exById(r.exId);
      if (ex) bits.push("フォルダ：" + esc(ex.name));
      if (r.memo) bits.push("メモ：" + esc(String(r.memo).slice(0, 80)));
      var ft = fieldText(r);
      if (ft) bits.push(esc(ft));
      if ((r.tags || []).length) bits.push("#" + r.tags.map(esc).join(" #"));
      if (r.fav) bits.push("★");
      if (!bits.length) bits.push("（メモなし）");
    } else {
      bits.push(esc(r.name || "（名前なし）"));
      if (r.date) bits.push(esc(r.date));
      if (r.venue) bits.push(esc(r.venue));
    }
    return bits.join("<br>");
  }
  function clashSheet() {
    countClash().then(function (rows) {
      if (!rows.length) { closeSheet(); toast("ぶつかっている記録はありません"); return; }
      var thumbs = [];
      rows.forEach(function (c) {
        if (c.store !== "items") return;
        var r = c.mine || c.theirs;
        if (r && r.thumbId) thumbs.push(r.thumbId);
      });
      return ensureUrls(thumbs).then(function () {
        sheet('<div class="panel-head"><h3>ぶつかった記録（' + rows.length + "）</h3>"
          + '<button class="iconbtn" id="clClose" aria-label="閉じる"><svg><use href="#i-x"/></svg></button></div>'
          + '<div class="panel-body"><div class="stack">'
          + rows.map(function (c) {
              var r = c.mine || c.theirs, img = r && r.thumbId && urlCache[r.thumbId];
              var del = !c.mine || !c.theirs;
              return '<div class="clash">'
                + '<div class="clhead">' + (img ? '<img src="' + img + '" alt="">' : "")
                + "<b>" + clashKind(c.store) + "</b></div>"
                + '<div class="cl2"><div><span>この端末</span>' + clashSay(c.store, c.mine) + "</div>"
                + "<div><span>" + esc(c.devName || "ほかの端末") + "</span>" + clashSay(c.store, c.theirs) + "</div></div>"
                + '<div class="clbtns">'
                + (del
                  ? '<button class="ghost" data-cl="' + esc(c.id) + '" data-pick="keep">残す</button>'
                    + '<button class="ghost" data-cl="' + esc(c.id) + '" data-pick="drop">消す</button>'
                  : '<button class="ghost" data-cl="' + esc(c.id) + '" data-pick="mine">こちら</button>'
                    + '<button class="ghost" data-cl="' + esc(c.id) + '" data-pick="theirs">あちら</button>'
                    + '<button class="ghost" data-cl="' + esc(c.id) + '" data-pick="both">両方</button>')
                + "</div></div>";
            }).join("")
          + "</div></div>", "dialog");
        $("clClose").onclick = closeSheet;
        Array.prototype.forEach.call(document.querySelectorAll("[data-cl]"), function (b) {
          b.onclick = function () {
            var id = b.getAttribute("data-cl"), c = null;
            rows.forEach(function (x) { if (x.id === id) c = x; });
            if (!c) return;
            settleClash(c, b.getAttribute("data-pick")).then(function () {
              return reloadAll();
            }).then(function () {
              return countClash();
            }).then(function (left) {
              if (left.length) clashSheet();
              else { closeSheet(); toast("選び終わりました。「同期する」で、ほかの端末にも伝わります"); }
            }).catch(function (e) { toast(why(e), true); });
          };
        });
      });
    });
  }
  /* 選んだ答えを書く。どれを選んでも、両方の版の札を hist に入れておく。
     そうすると、相手の端末は「この答えは自分の版を知ったうえのもの」と分かり、
     次の同期でもうぶつからずに、こちらの答えを採る */
  function settleClash(c, pick) {
    var st = c.store, k = c.id;
    var tags = [];
    [c.mine, c.theirs].forEach(function (r) {
      if (!r) return;
      tags = tags.concat(histOf(r)).concat([verOf(r)]);
    });
    if (c.tomb) tags = tags.concat([c.tomb.ver, c.tomb.del]).concat(histOf(c.tomb));
    function merged(base) {
      var h = histOf(base).slice();
      tags.forEach(function (t) { if (t && h.indexOf(t) < 0) h.push(t); });
      return h.slice(-HIST_MAX);
    }
    var done = DB.dropRaw([["clash", k]], []);
    if (pick === "both" && c.mine && c.theirs) {
      /* こちらはそのまま残し（相手の版も知った印をつける）、相手のものは別の1件として足す */
      return done.then(function () { return DB.get(st, c.rid); }).then(function (now) {
        var a = now || c.mine;
        a.hist = merged(a);
        var b = JSON.parse(JSON.stringify(c.theirs));
        b.id = uid(); delete b.ver; delete b.hist; delete b.upAt;
        if (st !== "items" && b.name) b.name = dedupeName(b.name + "（" + (c.devName || "ほかの端末") + "）");
        return DB.putMany([[st, a], [st, b]]);
      });
    }
    if (pick === "mine" || pick === "keep") {
      if (c.mine) {
        return done.then(function () { return DB.get(st, c.rid); }).then(function (now) {
          var a = now || c.mine;
          a.hist = merged(a);
          return DB.put(st, a);
        });
      }
      /* こちらは消していて、残すを選んだ：相手のものを戻す */
      return done.then(function () {
        var b = JSON.parse(JSON.stringify(c.theirs));
        b.hist = merged(b);
        return DB.dropRaw([["gone", k]], []).then(function () { return DB.put(st, b); });
      });
    }
    if (pick === "theirs" || pick === "drop") {
      if (c.theirs) {
        return done.then(function () {
          var b = JSON.parse(JSON.stringify(c.theirs));
          b.hist = merged(b);
          /* こちらで消していたなら、その「消した」は片づける */
          return (c.mine ? Promise.resolve() : DB.dropRaw([["gone", k]], [])).then(function () { return DB.put(st, b); });
        });
      }
      /* 向こうは消していて、消すを選んだ：こちらも消す。
         写真そのものは、同期の前の控えが指している間は残る */
      return done.then(function () {
        if (!c.mine) return null;
        return DB.get(st, c.rid).then(function (now) {
          if (!now) return null;
          now.hist = merged(now);
          return DB.putRaw(st, now).then(function () { return DB.del(st, c.rid); });
        });
      });
    }
    return done;
  }



  /* ダウンロードして取り込む。いまあるものを消さず、足して合わせる */
  function pullOne(row, after) {
    progress(5);
    toast("ダウンロードしています…");
    Shelf.get(row.fileId).then(function (blob) {
      progress(40);
      return restore(new File([blob], row.name, { type: "application/zip" }));
    }).then(function () {
      remember("pulledAt", String(Date.now()));
      if (after) after();
    }).catch(function (e) { progress(100); toast(why(e), true); });
  }

  function whenTxt(ms) {
    if (!ms) return "まだありません";
    var d = new Date(Number(ms));
    return d.getFullYear() + "/" + pad2(d.getMonth() + 1) + "/" + pad2(d.getDate())
      + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
  }

  /* ============================================================
     セーブ・ロード
     ドライブに5つスロットを持つ。押したときだけ、そのときの
     ぜんぶを1個のZIPにして置く。戻すときは、そのスロットの
     中身を足し直す。同期とは別のしくみで、別の場所に置く。
     ============================================================ */
  var SAVE_SLOTS = 5;
  function saveName(n) { return ROOT_NAME + "_セーブ" + n + ".zip"; }
  var SAVE_RE = new RegExp("^(" + ROOT_NAME + "|" + OLD_ROOT + ")_セーブ([1-9])\\.zip$");

  /* 保存したことを手元にも控える。
     ドライブの一覧は、置いた直後だと返ってこないことがある。
     「保存しました」と出たのにスロットが空のまま、という
     気持ちの悪い見え方を防ぐため、こちらの控えも合わせて出す */
  function slotMemo(n, o) {
    if (o) remember("slot" + n, JSON.stringify(o));
    else remember("slot" + n, "");
  }
  function slotRecall(n) {
    try { return JSON.parse(recall("slot" + n) || "null"); } catch (e) { return null; }
  }

  function listSaves() {
    return Shelf.root().then(function (id) {
      return Shelf.list(id).then(function (rows) {
        var by = {};
        (rows || []).forEach(function (r) {
          var m = SAVE_RE.exec(r.name);
          if (m) by[Number(m[2])] = r;
        });
        for (var n = 1; n <= SAVE_SLOTS; n++) {
          var memo = slotRecall(n);
          if (by[n]) {
            /* ドライブで見えた。控えを今のものに置き直す */
            slotMemo(n, { id: by[n].fileId, at: by[n].at, size: by[n].size, note: by[n].note || "" });
          } else if (memo && memo.id) {
            /* まだ一覧に出てこない。控えから出す。
               10分たっても出てこないなら、消されたものとして忘れる */
            if (Date.now() - Number(memo.at || 0) < 10 * 60 * 1000) {
              by[n] = { fileId: memo.id, name: saveName(n), at: memo.at, size: memo.size, note: memo.note || "" };
            } else {
              slotMemo(n, null);
            }
          }
        }
        return { by: by };
      });
    });
  }

  function slotTitle(n, r) { return (r && r.note) || ("スロット " + n); }

  function saveSlot(n, after, note) {
    var room = null;
    toast("ドライブに接続しています…");
    Shelf.root().then(function (id) {
      room = id;
      return makeBackup(null, null);
    }).then(function (zip) {
      progress(92);
      toast("保存しています…（" + mb(zip.size) + "）");
      return Shelf.save(room, saveName(n), zip).then(function (r) {
        /* 置いた番号を手元に控える。ドライブの一覧が追いつかなくても、
           これで出せるし、ここから戻すこともできる */
        if (!r || !r.id) return zip;
        var keep = note != null ? note : ((slotRecall(n) || {}).note || "");
        slotMemo(n, { id: r.id, at: Date.now(), size: zip.size, note: keep });
        if (note == null) return zip;
        return Shelf.describe(r.id, note).then(function () { return zip; }, function () { return zip; });
      });
    }).then(function (zip) {
      progress(100);
      remember("pushedAt", String(Date.now()));
      toast("スロット " + n + " に保存しました（" + mb(zip.size) + "）");
      if (after) after();
    }).catch(function (e) { progress(100); toast(why(e), true); });
  }

  function saveSheet() {
    sheet('<div class="panel-head"><h3>セーブ・ロード</h3>'
      + '<button class="iconbtn" id="svClose" aria-label="閉じる"><svg><use href="#i-x"/></svg></button></div>'
      + '<div class="panel-body"><div class="stack" id="svBody">'
      + '<div class="saveflag">探しています…</div></div></div>', "dialog");
    $("svClose").onclick = closeSheet;
    paintSaves();
  }

  function paintSaves() {
    var box = $("svBody");
    if (!box) return;
    listSaves().then(function (got) {
      if (!$("svBody")) return;
      var h = "", n;
      for (n = 1; n <= SAVE_SLOTS; n++) {
        var r = got.by[n];
        h += '<button class="rowbtn" data-slot="' + n + '"><div><b>' + esc(slotTitle(n, r)) + "</b>"
          + "<span>" + (r ? esc(whenTxt(r.at) + " ・ " + mb(r.size)) : "空") + "</span></div>"
          + '<svg><use href="#i-' + (r ? "out" : "up") + '"/></svg></button>';
      }
      $("svBody").innerHTML = h;
      Array.prototype.forEach.call($("svBody").querySelectorAll("[data-slot]"), function (b) {
        b.onclick = function () {
          var k = Number(b.getAttribute("data-slot"));
          var r = got.by[k];
          if (!r) return askSave(k, null);
          slotMenu(k, r);
        };
      });
    }).catch(function (e) {
      if ($("svBody")) $("svBody").innerHTML = '<div class="saveflag" style="color:var(--rec)">' + esc(why(e)) + "</div>";
    });
  }

  function nowSize() {
    return (browseAll || []).reduce(function (a, b) { return a + (b.bytes || 0); }, 0);
  }

  function askSave(n, r) {
    var size = nowSize();
    if (!r) {
      /* 空のスロットは、名前を決めてそのまま保存する */
      askText({
        title: "スロット " + n + " に保存",
        body: size ? "だいたい " + mb(size) : "",
        value: "スロット " + n,
        ok: "保存する"
      }, function (v) {
        saveSlot(n, function () { paintSaves(); }, v === "スロット " + n ? "" : v);
      });
      return;
    }
    askYesNo({
      title: "「" + slotTitle(n, r) + "」に上書き保存",
      body: "前の保存は消えます。" + (size ? "だいたい " + mb(size) + "。" : ""),
      ok: "上書き保存"
    }, function () { saveSlot(n, function () { paintSaves(); }); });
  }

  /* スロットを空にする。ドライブの容量はスロットの数だけ使うので、
     いらなくなったら消せるように。ごみ箱に移すだけなので、30日は戻せる */
  function dropSlot(n, r) {
    askYesNo({
      title: "「" + slotTitle(n, r) + "」を空にする",
      body: mb(r.size) + " がドライブから消えます。",
      ok: "空にする"
    }, function () {
      Shelf.trash(r.fileId).then(function () {
        slotMemo(n, null);
        toast("空にしました");
        paintSaves();
      }, function (e) { toast(why(e), true); });
    });
  }

  function renameSlot(n, r) {
    askText({ title: "名前を変える", value: slotTitle(n, r), ok: "決定" }, function (v) {
      var note = v === "スロット " + n ? "" : v;
      var memo = slotRecall(n) || {};
      memo.note = note;
      slotMemo(n, memo);
      Shelf.describe(r.fileId, note).then(function () { paintSaves(); },
        function (e) { toast(why(e), true); paintSaves(); });
    });
  }

  function askLoad(r, title) {
    askYesNo({
      title: title + "に戻す",
      body: "いまこの端末にあるものは消えません。足りないものだけが足されます。"
        + "同じものが両方にあるときは、保存したほうで上書きされます。",
      ok: "戻す"
    }, function () { pullOne(r, function () { paintSaves(); }); });
  }

  function slotMenu(n, r) {
    $("minibox").innerHTML = "<h4>" + esc(slotTitle(n, r)) + "</h4>"
      + "<p>" + esc(whenTxt(r.at) + " ・ " + mb(r.size)) + "</p>"
      + '<div class="minibtns" style="flex-wrap:wrap">'
      + '<button class="ghost" id="svNo">やめる</button>'
      + '<button class="ghost" id="svName">名前を変える</button>'
      + '<button class="ghost" id="svOver">上書き保存</button>'
      + '<button class="ghost" id="svDrop">空にする</button>'
      + '<button class="cta" id="svLoad" style="background:var(--ink);color:#fff">ここに戻す</button>'
      + "</div>";
    noAutofill($("minibox"));
    $("mini").className = "mini on";
    $("svNo").onclick = miniClose;
    $("svName").onclick = function () { miniClose(); renameSlot(n, r); };
    $("svOver").onclick = function () { miniClose(); askSave(n, r); };
    $("svDrop").onclick = function () { miniClose(); dropSlot(n, r); };
    $("svLoad").onclick = function () { miniClose(); askLoad(r, "「" + slotTitle(n, r) + "」"); };
  }

  var syncWatch = null;
  /* 同期のボタンの下の一行。走っている間は様子、ふだんは前回の時刻 */
  function syncSay() {
    if (syncing) return syncStep || "いま同期しています…";
    return (unsent ? "未送信あり・" : "") + "前回：" + whenTxt(recall("syncAt"));
  }
  function putSay() {
    return (unsent ? "未送信あり・" : "") + "前回：" + whenTxt(recall("sentAt"));
  }

  /* 「くわしい操作」を開いたかどうか。押したあとに画面を描き直しても閉じないように、
     アプリを閉じるまで覚えておく */
  var tmMoreOpen = false;
  function teamSheet() {
    function paintTeam() {
      var on = Shelf.linked();
      var body = on
        ? '<div class="meblock">'
            /* button ではなく label にする。JS から選ぶ窓を開くやり方は、
               パソコンのブラウザによっては黙って無視される。
               label なら、ブラウザ自身が窓を開くので確実 */
            + '<label class="mebig' + (SKIN.me ? " pic" : "") + '" id="tmFace" for="skinIn" role="button"'
            + ' aria-label="アイコンの絵を選ぶ"'
            + (SKIN.me ? " style=\"background-image:url('" + SKIN.me + "')\"" : "") + ">"
            + (SKIN.me ? "" : esc(meLetter()))
            + '<span class="meplus"><svg><use href="#i-plus"/></svg></span></label>'
            + '<div class="mewho"><b>ログイン中</b><span>'
            + (Shelf.who() ? esc(Shelf.who()) : "このGoogleアカウント") + "</span></div>"
          + "</div>"
          + (SKIN.me ? '<button class="ghost" id="tmFaceOff" style="width:100%">アイコンの絵をやめて、頭文字に戻す</button>' : "")
          + '<div class="field"><label class="label" for="tmDev">この端末の呼び名</label>'
          + '<input class="inp" id="tmDev" value="' + esc(deviceName()) + '">'
          + '<div class="hintline">送ったものを見分けるための名前です。端末ごとに1つ保管します</div></div>'
          + '<div class="label" style="margin-top:10px">ほかの端末とそろえる</div>'
          /* 同期は押したときだけ（v130）。ふだんはこの1つを押せばよい */
          + '<button class="rowbtn' + (syncing ? " working" : "") + '" id="tmSync"><div><b>同期する</b>'
          + '<span id="tmSyncSay">' + syncSay() + "</span></div>"
          + '<svg><use href="#i-sync"/></svg></button>'
          + (clashN ? '<button class="rowbtn" id="tmClash"><div><b>ぶつかった記録 ' + clashN + " 件</b>"
              + "<span>どちらを残すか選んでください</span></div>"
              + '<svg><use href="#i-help"/></svg></button>' : "")
          + '<button class="rowbtn" id="tmSnap"><div><b>控えから戻す</b>'
          + "<span>同期の前の形に戻せます（直近3回）</span></div>"
          + '<svg><use href="#i-back"/></svg></button>'
          + '<button class="rowbtn" id="tmSave"><div><b>セーブ・ロード</b>'
          + "<span>5つのスロットに控えを取り、好きなところに戻せます</span></div>"
          + '<svg><use href="#i-up"/></svg></button>'
          /* ふだんは「同期する」だけでよい（v131）。片方だけの同期と、
             困ったときに調べる道具は、閉じた「くわしい操作」の中にしまう */
          + '<details class="more" id="tmMore"' + (tmMoreOpen ? " open" : "") + '><summary>くわしい操作</summary><div class="stack">'
          + '<button class="rowbtn" id="tmGet"><div><b>取り込むだけ</b>'
          + "<span>前回：" + whenTxt(recall("tookAt")) + "</span></div>"
          + '<svg><use href="#i-sync"/></svg></button>'
          + '<button class="rowbtn" id="tmPut"><div><b>送るだけ</b>'
          + '<span id="tmPutSay">' + putSay() + "</span></div>"
          + '<svg><use href="#i-up"/></svg></button>'
          + '<button class="rowbtn" id="tmTest"><div><b>やりとりできるか試す</b>'
          + "<span>置き場所を1つ作って、すぐ消します。写真は送りません</span></div>"
          + '<svg><use href="#i-share"/></svg></button>'
          + '<button class="rowbtn" id="tmProbe"><div><b>置き場を調べる</b>'
          + "<span>ドライブのどこを見ているか、何が置かれているかを出します。"
          + "片方の端末だけそろわないときに、二台で見比べてください</span></div>"
          + '<svg><use href="#i-help"/></svg></button>'
          + '<div id="tmProbeOut"></div>'
          + "</div></details>"
          + '<button class="danger" id="tmOff">ログアウト</button>'
        : '<button class="rowbtn" id="tmOn"><div><b>Googleでログイン</b></div>'
          + '<svg><use href="#i-sync"/></svg></button>';

      sheet('<div class="panel-head"><h3>アカウント</h3>'
        + '<button class="iconbtn" id="tmClose" aria-label="閉じる"><svg><use href="#i-x"/></svg></button></div>'
        + '<div class="panel-body"><div class="stack">'
        + '<div class="hintline">Googleでログインすると、ほかの端末でも同じフォルダが見られます。'
        + "保存先はあなたのGoogleドライブです。</div>"
        + body
        + '<div class="saveflag" id="tmSay"></div>'
        + '<button class="hintline" id="tmHelp" style="text-align:left;text-decoration:underline;cursor:pointer">'
        + "詳しくはヘルプへ</button>"
        + "</div></div>", "dialog");

      $("tmClose").onclick = closeSheet;
      $("tmHelp").onclick = faqSheet;
      var say = function (t, bad) {
        var e = $("tmSay");
        if (e) { e.textContent = t; e.style.color = bad ? "var(--rec)" : ""; }
      };

      var on1 = $("tmOn");
      if (on1) on1.onclick = function () {
        say("Googleを開いています…");
        Shelf.link().then(function () {
          return deviceCheck(true);
        }).then(function () {
          toast("ログインしました");
          paintMe();
          paintTeam();
        }).catch(function (e) { say(why(e), true); });
      };

      var fc = $("tmFace");
      /* 窓はブラウザが開く（label）。ここでは「どこに入れるか」だけ決める */
      if (fc) fc.onclick = function () { skinSlot = "me"; fileWait(); };
      var fo = $("tmFaceOff");
      if (fo) fo.onclick = function () { clearSkin("me"); };

      var dev = $("tmDev");
      if (dev) dev.onchange = function () {
        remember("devname", this.value.trim());
        toast("この端末は「" + deviceName() + "」として送ります");
      };

      var mo = $("tmMore");
      if (mo) mo.ontoggle = function () { tmMoreOpen = mo.open; };
      var sb = $("tmSync");
      if (sb) sb.onclick = function () {
        if (dev) remember("devname", dev.value.trim());
        syncNow(function () { teamSheet(); }, false, "both");
      };
      var cl = $("tmClash");
      if (cl) cl.onclick = clashSheet;
      var sn = $("tmSnap");
      if (sn) sn.onclick = snapSheet;
      var sy = $("tmGet");
      if (sy) sy.onclick = function () {
        if (dev) remember("devname", dev.value.trim());
        syncNow(function () { teamSheet(); }, false, "down");
      };
      var pu = $("tmPut");
      if (pu) pu.onclick = function () {
        if (dev) remember("devname", dev.value.trim());
        syncNow(function () { teamSheet(); }, false, "up");
      };

      /* 走っている間は、この行に様子を出し続ける。
         初回は写真が何十枚もあって何分もかかるので、
         止まっていないことが見えないと、押し直したくなる */
      clearInterval(syncWatch);
      syncWatch = setInterval(function () {
        var e = $("tmSyncSay");
        if (!e) { clearInterval(syncWatch); syncWatch = null; return; }
        var row = $("tmSync"), e2 = $("tmPutSay");
        if (row) row.classList.toggle("working", !!syncing);
        e.textContent = syncSay();
        if (e2) e2.textContent = putSay();
      }, 1200);

      var sv = $("tmSave");
      if (sv) sv.onclick = function () {
        if (dev) remember("devname", dev.value.trim());
        saveSheet();
      };

      var pb = $("tmProbe");
      if (pb) pb.onclick = function () {
        var box = $("tmProbeOut");
        if (!box) return;
        box.innerHTML = '<div class="saveflag">調べています…</div>';
        probePlace().then(function (r) {
          if (!$("tmProbeOut")) return;
          var names = devNames();
          $("tmProbeOut").innerHTML = '<div class="qabody" style="margin-top:6px">'
            + "<p>版：<b>v" + esc(APPVER) + "</b></p>"
            + "<p>この端末の札：<b>" + esc(devId()) + "</b>（" + esc(deviceName()) + "）</p>"
            + "<p>アカウント：<b>" + esc(Shelf.who() || "不明") + "</b></p>"
            + "<p>「フォルポ」フォルダの数：<b>" + r.roots + "</b>"
            + (r.roots > 1 ? "　← 二つ以上あります。いちばん古いほうを使います" : "")
            + "</p>"
            + "<p>使っているフォルダ：<b>" + esc(String(r.root).slice(0, 8)) + "…</b></p>"
            + "<p>「同期」フォルダの数：<b>" + r.rooms + "</b>"
            + "　／　「中身」フォルダの数：<b>" + r.bins + "</b>"
            + (r.rooms > 1 || r.bins > 1 ? "　← 重なっていますが、両方から読んでいます" : "")
            + "</p>"
            + "<p>置かれている記録：<b>" + r.devs.length + "台</b></p>"
            + (r.devs.length
                ? "<ul>" + r.devs.map(function (d) {
                    return "<li>" + esc(names[d.dev] || (d.dev === devId() ? deviceName() : "別の端末"))
                      + "（" + esc(d.dev) + "）・" + whenTxt(d.at) + "・" + mb(d.size)
                      + (d.faceAt ? "<br>アイコン：" + esc(String(d.face || "なし").replace("skin_me~", "")) + "・"
                        + whenTxt(d.faceAt) + (d.face ? (d.faceHere ? "・実物あり" : "・<b>実物なし</b>") : "") : "")
                      + (d.miss && d.miss.length
                        ? "<br>置き場に無い写真：<b>" + d.miss.length + "件</b>"
                          + d.miss.slice(0, 5).map(function (m) {
                              return "<br>・" + (m.ex ? "「" + esc(m.ex) + "」" : "フォルダ不明") + "の" + esc(m.kind)
                                + (m.at ? "（" + whenTxt(m.at) + "）" : "")
                                + (m.here ? "・この端末にはある" : "・この端末にも無い");
                            }).join("")
                        : (d.miss ? "<br>置き場に無い写真：なし" : ""))
                      + "</li>";
                  }).join("") + "</ul>"
                : "")
            + "<p>置かれている写真の数：<b>" + r.parts + "</b></p>"
            + "<p>この端末のアイコン：" + esc(skinVer("me") || "なし") + "・" + (faceAt() ? whenTxt(faceAt()) : "—") + "</p>"
            + "</div>";
        }).catch(function (e) {
          if ($("tmProbeOut")) $("tmProbeOut").innerHTML =
            '<div class="saveflag" style="color:var(--rec)">' + esc(why(e)) + "</div>";
        });
      };

      var off = $("tmOff");
      if (off) off.onclick = function () {
        Shelf.unlink().then(function () { toast("ログアウトしました"); paintMe(); paintTeam(); });
      };

      var t = $("tmTest");
      if (t) t.onclick = function () {
        say("試しています…");
        var made = null;
        Shelf.newRoom(ROOT_NAME + "_接続の確認").then(function (id) {
          made = id;
          return Shelf.put(id, "test.txt", new Blob(["ok"], { type: "text/plain" }));
        }).then(function () {
          return Shelf.list(made);
        }).then(function (rows) {
          if (!rows.length) throw new Error("置いたはずのものが見つかりませんでした。");
          return Shelf.drop(made);
        }).then(function () {
          say("やりとりできました。片付けも済んでいます");
          toast("問題ありません");
        }).catch(function (e) {
          say(why(e), true);
          if (made) Shelf.drop(made).catch(function () {});
        });
      };
    }
    paintTeam();

    /* 名前は覚えてあるぶんをすぐ出す。裏で静かに確かめ直すだけ。
       ここで link() を呼ぶと、開くたびに許可画面が出てしまう */
    if (Shelf.linked()) {
      var had = Shelf.who();
      Shelf.refresh().then(function (n) {
        if (n === had) return;
        paintMe();
        if ($("tmSay")) paintTeam();
      }).catch(function () {});
    }
  }

  /* ============================================================
     使い方・困ったとき
     ------------------------------------------------------------
     画面の中に長い説明を置くと、そこだけ文字だらけになる。
     説明はここに集めて、知りたい人が開くようにする。
     たたんであるので、開いたときの眺めは短い。
     ============================================================ */
  function qa(title, body) {
    return "<details class=\"qa\"><summary>" + esc(title) + "</summary>"
      + '<div class="qabody">' + body + "</div></details>";
  }

  /* 問い合わせ先。決まったら入れる。空のあいだは押しても準備中と出す */
  var SUPPORT_MAIL = "";

  function helpSheet() {
    sheet('<div class="panel-head"><h3>ヘルプ</h3>'
      + '<button class="iconbtn" id="hmClose" aria-label="閉じる"><svg><use href="#i-x"/></svg></button></div>'
      + '<div class="panel-body"><div class="stack">'
      + '<button class="rowbtn" id="hmFaq"><div><b>よくある質問</b></div><svg><use href="#i-help"/></svg></button>'
      + '<button class="rowbtn" id="hmMail"><div><b>メールで問い合わせ</b></div><svg><use href="#i-share"/></svg></button>'
      + "</div></div>", "dialog");
    $("hmClose").onclick = closeSheet;
    $("hmFaq").onclick = faqSheet;
    $("hmMail").onclick = function () {
      if (!SUPPORT_MAIL) { toast("問い合わせ先は準備中です"); return; }
      var sub = encodeURIComponent("フォルポについて（v" + APPVER + "）");
      location.href = "mailto:" + SUPPORT_MAIL + "?subject=" + sub;
    };
  }

  function faqSheet() {
    sheet('<div class="panel-head"><h3>よくある質問</h3>'
      + '<button class="iconbtn" id="hpClose" aria-label="閉じる"><svg><use href="#i-x"/></svg></button></div>'
      + '<div class="panel-body"><div class="stack">'

      + '<div class="hintline">フォルポは、ひとつの出来事ごとにフォルダを作って、'
      + "その場で撮ったもの・書いたものを放り込んでいくアプリです。</div>"

      + qa("はじめかた",
          "<p>" + plusWhere() + "<b>＋ 新しくつくる</b>から、出来事ごとにフォルダを1つ作ります。"
          + "展示会、取材、旅、会議。テンプレートを選ぶと、名前とメモの形が最初から入ります。</p>"
          + "<p>フォルダを開いて、" + plusWhere() + "<b>＋</b>から 撮る・写真・音声・動画・書類・メモ。"
          + "数の上限はありません。手が離せないときは、声で残せます。</p>")

      + qa("並べ替えと、写真を編集する",
          "<p>タイルを<b>長押ししてから指を動かす</b>と、好きな順に並べ替えられます。</p>"
          + "<p>左上に来たものが、そのままホームでのフォルダの<b>表紙</b>になります。</p>"
          + "<p>写真を開いて<b>編集する</b>を押すと、回す・切り取る・明るさを変えられます。"
          + "元の写真は残してあるので、いつでも<b>元に戻す</b>が効きます。</p>")

      + qa("さがす",
          "<p>上の枠にメモ・タグ・名前を打つと、<b>全部のフォルダをまたいで</b>探します。</p>"
          + "<p>フォルダに「仕事」「旅」などの<b>カテゴリ</b>を付けておくと、"
          + "ホームの上でそれを押したとき、そのフォルダだけが並びます。</p>"
          + "<p>★を付けたものだけを並べることもできます。</p>")

      + qa("iPhoneとパソコンで同じ中身にする",
          "<p>使う端末それぞれで、画面の<b>" + meWhere() + "</b>から同じGoogleアカウントにログインします。"
          + "</p><p>写真はあなたのGoogleドライブに直接保存されます。フォルポのサーバーには送られません。</p>"
          + "<p>ログインしなくても、この端末ではそのまま使えます。</p>"
          + "<p>同期は<b>「同期する」を押したときだけ</b>動きます。まだ送っていないものがあると、画面の上に「未送信あり」と出ます。</p>"
          + "<p>写真は<b>一度送れば二度は送りません</b>。2回目からは記録だけなので、通信はごくわずかです。</p>"
          + "<p>同じものを両方の端末で直していたときは、黙って上書きしません。<b>どちらを残すか選ぶ画面</b>が出ます。"
          + "片方で消して、もう片方で直していたときも同じです。</p>"
          + "<p>同期の前には、自動で<b>控え</b>を取ります。「控えから戻す」で、直近3回の同期の前の形に戻せます。</p>")

      + qa("セーブ・ロード",
          "<p>いまの中身をまるごとひとつにまとめて、ドライブの5つのスロットに置きます。"
          + "同じスロットに保存すると、そのスロットの前の分と入れ替わります。</p>"
          + "<p>スロットを押して<b>ここに戻す</b>で、そこまで戻せます。"
          + "いまの中身は消えず、足りないものだけが足されます。</p>"
          + "<p>ドライブに置いたファイルは<b>フォルポがまとめた形</b>です。"
          + "ドライブのアプリで開こうとすると「サポートされていないファイル形式です」と出ますが、"
          + "壊れているわけではありません。中身を見るときは、フォルポの「ここに戻す」を使ってください。</p>")

      + qa("機種変更・バックアップ",
          "<p>設定の<b>まるごとバックアップ</b>で、すべてをZIPにして書き出せます。"
          + "新しい端末でフォルポを開き、<b>バックアップ／共有されたZIPを読み込む</b>から読ませてください。</p>"
          + "<p>フォルダ1つだけを人に渡したいときは、そのフォルダを開いて"
          + "設定 → <b>このフォルダを共有する</b>。相手も同じ読み込み口から開けます。</p>")

      + qa("うまくいかないとき",
          "<p><b>新しい版が来ない</b><br>アプリをいったん完全に閉じて、開き直してください。"
          + "いまの版は、この設定画面の見出しの横に出ています（v" + esc(APPVER) + "）。</p>"
          + "<p><b>「ログインが切れました」と出た</b><br>合鍵の期限が切れただけです。"
          + meWhere() + "から、もう一度ログインすれば直ります。</p>"
          + "<p><b>片方の端末にだけ出てこない</b><br>その端末がまだログインしていない可能性があります。"
          + meWhere() + "を押すと、いまログインしている端末が並びます。"
          + "そこに出てこない端末では、ログインして「同期する」を一度押してください。</p>"
          + "<p><b>ログインしているのに、相手の端末が出てこない</b><br>"
          + meWhere() + " → <b>くわしい操作</b> → <b>置き場を調べる</b>を、両方の端末で押して見比べてください。"
          + "「使っているフォルダ」が同じなら、あとは同期を押すだけでそろいます。"
          + "違っていても、もう一度同期すれば、古いほうのフォルダに自動でそろいます。</p>"
          + "<p><b>写真のところが空のまま</b><br>相手の端末が、まだ写真を送り終わっていません。"
          + "相手の端末で「同期する」を押し、送り終わるまで開いたままにしておくと、次の同期で届きます。</p>"
          + "<p><b>一緒に使う人がログインできない</b><br>いまはお試しの段階で、"
          + "Google側に登録した人しか使えません。その人のGmailを登録する必要があります。</p>"
          + "<p><b>容量が気になる</b><br>設定の<b>端末の使用量</b>で見られます。"
          + "写真は取り込むときに縮められます（設定の<b>写真の大きさ</b>で変えられます）。</p>")

      + qa("データはどこにあるか",
          "<p>写真・録音・動画・メモは、すべて<b>この端末の中</b>にあります。"
          + "フォルポのサーバーに送られることはありません。</p>"
          + "<p>同期をつないだときだけ、<b>あなた自身のGoogleドライブ</b>を通ります。"
          + "フォルポが触れるのは、フォルポが作ったファイルだけです。"
          + "ドライブのほかのファイルは見えません。</p>")

      + "</div></div>"
      + '<div class="panel-foot"><span class="label">フォルポ v' + esc(APPVER) + "</span></div>", "dialog");

    $("hpClose").onclick = closeSheet;
  }

  /* ============================================================
     設定・バックアップ
     ============================================================ */
  function menuDialog() {
    sheet('<div class="panel-head">'
      + '<h3><span style="color:var(--mark)">フォル</span>ポ'
      + '<span class="ver">v' + esc(APPVER) + "</span></h3>"
      + '<button class="iconbtn" id="sClose" aria-label="閉じる"><svg><use href="#i-x"/></svg></button></div>'
      + '<div class="panel-body"><div class="stack">'
      + '<button class="rowbtn" id="sNew"><div><b>新しく作る</b>'
      + '<span>テンプレートを選んで、フォルダを1つ作ります</span></div><svg><use href="#i-plus"/></svg></button>'
      + (screen === "folder" ? '<button class="rowbtn" id="sExport"><div><b>このフォルダを共有する</b><span>AirDrop・LINE・メールへ。端末の共有シートが開きます</span></div><svg><use href="#i-share"/></svg></button>' : "")
      + (screen === "folder" ? '<button class="rowbtn" id="sEdit"><div><b>このフォルダの設定</b><span>名前・カテゴリ・日付・場所・メモ・削除</span></div><svg><use href="#i-book"/></svg></button>' : "")
      + '<button class="rowbtn" id="sTags"><div><b>タグを見る・整理する</b>'
      + "<span>付けたタグの一覧。名前の付け替えと削除もここで</span></div><svg><use href=\"#i-tag\"/></svg></button>"
      + '<button class="rowbtn" id="sSize"><div><b>写真の大きさ</b>'
      + "<span>" + esc(photoSize().name) + "・長辺" + photoSize().edge + "px"
      + (asksSize() ? "。取り込むたびにきく" : "。取り込むときはきかない") + "</span></div><svg><use href=\"#i-cam\"/></svg></button>"
      + '<button class="rowbtn" id="sLook"><div><b>見た目を整える</b><span>配色・明るさ・書体・余白・角の丸み・列数</span></div><svg><use href="#i-paint"/></svg></button>'
      + installRow()
      + '<div class="field"><div class="label">端末の使用量</div>'
      + '<div class="gauge"><div class="gaugebar"><i id="gBar" style="width:0%"></i></div>'
      + '<div class="saveflag" id="gTxt">調べています…</div></div></div>'
      + '<button class="rowbtn" id="sBackup"><div><b>まるごとバックアップ</b>'
      + "<span>すべてのフォルダ・写真・メモを1つのZIPにして書き出します。機種変更のときはこれ。</span></div>"
      + '<svg><use href="#i-out"/></svg></button>'
      + '<label class="rowbtn" id="sRestore" for="restoreIn" role="button" style="cursor:pointer"><div><b>バックアップ／共有されたZIPを読み込む</b>'
      + "<span>まるごとのZIPでも、1フォルダ分のZIPでも。いまのデータに足されます。</span></div>"
      + '<svg><use href="#i-plus"/></svg></label>'
      + '<input id="restoreIn" class="offscreen" type="file" accept=".zip,application/zip">'
      + '<button class="rowbtn" id="sAd"><div><b>広告を消す</b>'
      + "<span>" + (adFree() ? "いまは消えています" : "買い切り。毎月の支払いはありません") + "</span></div>"
      + '<svg><use href="#i-star"/></svg></button>'
      + '<button class="rowbtn" id="sHelp"><div><b>ヘルプ</b>'
      + "<span>よくある質問・問い合わせ</span></div>"
      + '<svg><use href="#i-help"/></svg></button>'
      + '</div></div>'
      + '<div class="panel-foot"><span class="label">データはこの端末の中だけにあります</span></div>', "dialog");

    $("sClose").onclick = closeSheet;
    $("sNew").onclick = function () { closeSheet(); newExDialog(); };
    var xp = $("sExport");
    if (xp) xp.onclick = function () { closeSheet(); exportNotes(); };
    var e = $("sEdit");
    if (e) e.onclick = function () { closeSheet(); newExDialog(exById(curEx)); };

    if (navigator.storage && navigator.storage.estimate) {
      navigator.storage.estimate().then(function (s) {
        var used = s.usage || 0, quota = s.quota || 0;
        $("gBar").style.width = quota ? Math.max(1, Math.min(100, (used / quota) * 100)) + "%" : "0%";
        $("gTxt").textContent = mb(used) + (quota ? " / 使える上限 約" + mb(quota) : "");
      }).catch(function () { $("gTxt").textContent = "調べられませんでした"; });
    } else {
      $("gTxt").textContent = "この端末では調べられません";
    }

    $("sHelp").onclick = helpSheet;
    $("sLook").onclick = lookDialog;
    $("sAd").onclick = function () { closeSheet(); removeAdsDialog(); };
    $("sTags").onclick = function () {
      tagSheet(screen === "folder" ? "folder" : "shelf");
    };
    var ib = $("sInstall");
    if (ib) ib.onclick = function () {
      if (deferredInstall) {
        deferredInstall.prompt();
        deferredInstall.userChoice.then(function () { deferredInstall = null; closeSheet(); });
      } else {
        toast(isIOS() ? "共有ボタン →「ホーム画面に追加」を選んでください"
                      : "ブラウザのメニュー →「アプリをインストール」を選んでください");
      }
    };
    $("sSize").onclick = function () { closeSheet(); sizeSheet(); };
    $("sBackup").onclick = backup;
    $("sRestore").onclick = function () { fileWait(); };
    $("restoreIn").onchange = function () {
      var f = this.files && this.files[0];
      this.value = "";
      if (f) restore(f);
    };
  }

  /* 読み込める形のZIPを作る。フィルタを渡すと1フォルダだけにできる */
  function makeBackup(exFilter, itFilter) {
    progress(3);
    toast("まとめています…");
    var meta = { version: BACKUP_VER, madeAt: new Date().toISOString(), exhibitions: [], items: [], templates: [], boards: [], gone: [] };
    var entries = [], blobIds = [];

    /* 一部だけ書き出すときは、消えた記録まで持ち出さない。
       その相手に関係のない削除まで伝えてしまうため */
    var whole = !exFilter && !itFilter;
    return Promise.all([DB.all("exhibitions"), DB.all("items"), DB.all("templates"),
      whole ? DB.all("boards") : Promise.resolve([]),
      whole ? DB.all("gone") : Promise.resolve([])]).then(function (r) {
      meta.exhibitions = exFilter ? r[0].filter(exFilter) : r[0];
      meta.items = itFilter ? r[1].filter(itFilter) : r[1];
      meta.templates = r[2] || [];
      meta.boards = r[3] || [];
      meta.gone = r[4] || [];
      meta.items.forEach(function (it) {
        if (it.blobId && blobIds.indexOf(it.blobId) < 0) blobIds.push(it.blobId);
        if (it.thumbId && blobIds.indexOf(it.thumbId) < 0) blobIds.push(it.thumbId);
      });
      var i = 0;
      return new Promise(function (res) {
        (function next() {
          if (i >= blobIds.length) { res(); return; }
          var id = blobIds[i++];
          progress(3 + Math.round((i / blobIds.length) * 88));
          DB.get("blobs", id).then(function (b) {
            if (b && b.blob) return b.blob.arrayBuffer().then(function (ab) {
              entries.push({ name: "blobs/" + id, u8: new Uint8Array(ab) });
            });
          }).catch(function () {}).then(next);
        })();
      });
    }).then(function () {
      entries.unshift({ name: "data.json", u8: new TextEncoder().encode(JSON.stringify(meta)) });
      return zipWrite(entries);
    });
  }

  function backup() {
    makeBackup(null, null).then(function (zip) {
      return handOver(zip, "フォルポ_バックアップ_" + today() + ".zip").then(function (how) {
        progress(100);
        if (how !== "cancel") toast("バックアップを書き出しました（" + mb(zip.size) + "）");
      });
    }).catch(function (e) { progress(100); toast(why(e), true); });
  }

  /* バックアップ（data.json）の形式の版。中身の形を変えたら上げる */
  var BACKUP_VER = 4;

  function restore(file) {
    progress(5);
    toast("読み込んでいます…");
    file.arrayBuffer().then(function (ab) {
      var files = zipRead(ab), meta = null, blobs = {};
      files.forEach(function (f) {
        if (f.name === "data.json") meta = JSON.parse(new TextDecoder().decode(f.u8));
        else if (f.name.indexOf("blobs/") === 0) blobs[f.name.slice(6)] = f.u8;
      });
      if (!meta) throw new Error("このZIPにはバックアップのデータが入っていません。");
      if (Number(meta.version || 1) > BACKUP_VER) {
        throw new Error("新しい版のフォルポで作ったバックアップです。アプリを新しくしてから読み込んでください。");
      }
      return Promise.all([myRecords(), DB.all("brands")]).then(function (r) {
        return mergeBackup(meta, blobs, r[0], r[1]);
      });
    }).then(function (res) {
      if (!res) return null;
      var n = res.n;
      return applyBackup(res).then(function () {
        progress(100);
        toast("読み込みました（足した " + n.add + " 件・新しくした " + n.upd + " 件・"
          + "こちらのほうが新しくて残した " + n.keep + " 件）");
      });
    }).catch(function (e) { progress(100); toast(why(e), true); });
  }

  /* 戻すときの決まり（同期と同じ考え方）
     ・同じものが両方にあるなら、新しいほうを残す。古いバックアップで、きのうの直しを巻き戻さない
     ・「消した」という記録のほうが新しければ、消えたままにする。消したものを生き返らせない
     ・バックアップに入っている「消した」記録も取り込み、こちらの古いものは消す */
  function mergeBackup(meta, blobs, here, brandsHere) {
    var STORES = ["exhibitions", "items", "templates", "boards"];
    var mine = {};
    STORES.forEach(function (st) {
      mine[st] = {};
      (here[st] || []).forEach(function (x) { mine[st][x.id] = x; });
    });
    var tomb = {};
    function noteTomb(g) {
      if (!g || !g.store || !g.rid) return;
      var k = g.store + "/" + g.rid;
      if (!tomb[k] || Number(g.upAt) > Number(tomb[k].upAt)) tomb[k] = g;
    }
    (here.gone || []).forEach(noteTomb);
    (meta.gone || []).forEach(noteTomb);

    var pairs = [], kills = [], used = {}, n = { add: 0, upd: 0, keep: 0 };
    STORES.forEach(function (st) {
      (meta[st] || []).forEach(function (x) {
        if (!x || !x.id) return;
        var t = tomb[st + "/" + x.id];
        if (t && Number(t.upAt) >= Number(x.upAt || 0)) return;
        var cur = mine[st][x.id];
        if (!cur) { pairs.push([st, x]); n.add++; }
        else if (Number(x.upAt || 0) > Number(cur.upAt || 0)) { pairs.push([st, x]); n.upd++; }
        else { n.keep++; return; }
        if (st === "items") [x.blobId, x.thumbId, x.origId].forEach(function (id) { if (id) used[id] = x; });
      });
    });
    (meta.gone || []).forEach(function (g) {
      if (!g || !g.store || !g.rid) return;
      var cur = mine[g.store] && mine[g.store][g.rid];
      if (cur && Number(g.upAt) > Number(cur.upAt || 0)) kills.push([g.store, g.rid]);
      pairs.push(["gone", g]);
    });
    /* 昔の版の分類（brands）は、こちらに無いものだけ足す */
    var hadBrand = {};
    (brandsHere || []).forEach(function (b) { hadBrand[b.id] = 1; });
    (meta.brands || []).forEach(function (x) { if (x && x.id && !hadBrand[x.id]) pairs.push(["brands", x]); });

    /* 写真・録音の実物は、採った記録が指しているものだけ入れる */
    Object.keys(blobs).forEach(function (id) {
      var it = used[id];
      if (!it) return;
      /* 小さい絵（写真の縮小・動画の表紙）は JPEG。本体はそのものの種類。
           動画の表紙を動画の種類で入れると、戻したあと表紙が出なくなる */
      var small = it.thumbId === id && it.thumbId !== it.blobId;
      var type = small ? "image/jpeg" : (it.mime || "application/octet-stream");
      pairs.push(["blobs", { id: id, blob: new Blob([blobs[id]], { type: type }) }]);
    });
    return { meta: meta, pairs: pairs, kills: kills, n: n };
  }

  function applyBackup(res) {
    progress(60);
    /* 書いてある時刻のまま入れる。ここで今の時刻に塗り替えると、
       どちらが新しいか分からなくなる */
    return DB.putManyRaw(res.pairs).then(function () {
      return res.kills.length ? DB.dropRaw(res.kills, []) : null;
    }).then(function () {
      curEx = null; screen = "shelf"; curCat = "all";
      return Promise.all([DB.all("exhibitions"), DB.all("templates"), DB.all("boards")]);
    }).then(function (r) {
      exs = r[0].sort(function (a, b) { return String(b.date || "").localeCompare(String(a.date || "")); });
      takeTemplates(r[1]);
      boards = r[2] || [];
      remember("ex", "");
      closeSheet();
      return goShelf();
    });
  }
  /* ============================================================
     1枚を画面いっぱいで見る
     ------------------------------------------------------------
     はじめは全体が入る大きさ。横位置の写真は上下に余白がつくので、
     端が切れることはない。そこから、つまむか2回たたくと大きくなる。
     ============================================================ */
  var lensOff = null;   /* 開いているあいだの後片付け */

  function bigView(src) {
    if (!src || lensOff) return;
    var box = document.createElement("div");
    box.className = "lens";
    box.innerHTML = '<img class="lensimg" alt="">'
      + '<button class="lensx" aria-label="閉じる"><svg><use href="#i-x"/></svg></button>';
    var img = box.querySelector(".lensimg");
    img.src = src;
    document.body.appendChild(box);
    /* 画面の送りには手をつけない。下の画面が止めていることがあり、
       こちらで戻すと食い違う。この画面は全面を覆い、
       指の動きも受け取らないので、裏が動くことはない */
    requestAnimationFrame(function () { box.classList.add("on"); });

    var sc = 1, tx = 0, ty = 0;
    var pts = {}, nPts = 0, last = null, lastTap = 0, pinch = null;
    /* つまんで離すと指が2本続けて離れる。それを2回たたいたと取り違えて
       せっかく広げた大きさが戻っていた。
       指1本で、動かさずに、最後の1本が離れたときだけ「たたいた」と見る */
    var downX = 0, downY = 0, downAt = 0, moved = false, multi = false;

    function draw() {
      img.style.transform = "translate(" + tx + "px," + ty + "px) scale(" + sc + ")";
    }
    /* はみ出したぶんより外へは行かせない。
       写真が画面より小さい向きは、まん中に置いたままにする */
    function clamp() {
      var b = box.getBoundingClientRect();
      var w = img.clientWidth * sc, h = img.clientHeight * sc;
      var mx = Math.max(0, (w - b.width) / 2), my = Math.max(0, (h - b.height) / 2);
      tx = Math.max(-mx, Math.min(mx, tx));
      ty = Math.max(-my, Math.min(my, ty));
    }
    function zoomAt(next, cx, cy) {
      var b = box.getBoundingClientRect();
      var ox = cx - b.left - b.width / 2, oy = cy - b.top - b.height / 2;
      var k = next / sc;
      tx = ox - (ox - tx) * k;
      ty = oy - (oy - ty) * k;
      sc = next;
      clamp(); draw();
    }

    function close() {
      if (!lensOff) return;
      lensOff(); lensOff = null;
      box.classList.remove("on");
      setTimeout(function () { try { box.remove(); } catch (e) {} }, 180);
    }

    box.querySelector(".lensx").onclick = close;

    box.addEventListener("pointerdown", function (e) {
      pts[e.pointerId] = { x: e.clientX, y: e.clientY };
      nPts++;
      try { box.setPointerCapture(e.pointerId); } catch (x) {}
      if (nPts === 1) { downX = e.clientX; downY = e.clientY; downAt = Date.now(); moved = false; multi = false; }
      if (nPts >= 2) multi = true;
      if (nPts === 2) {
        var k = Object.keys(pts), a = pts[k[0]], c = pts[k[1]];
        pinch = { d: Math.hypot(a.x - c.x, a.y - c.y), s: sc };
      }
      last = { x: e.clientX, y: e.clientY };
    });

    box.addEventListener("pointermove", function (e) {
      if (!pts[e.pointerId]) return;
      pts[e.pointerId] = { x: e.clientX, y: e.clientY };
      if (Math.abs(e.clientX - downX) > 10 || Math.abs(e.clientY - downY) > 10) moved = true;
      if (nPts >= 2 && pinch) {
        var k = Object.keys(pts), a = pts[k[0]], c = pts[k[1]];
        var d = Math.hypot(a.x - c.x, a.y - c.y);
        if (pinch.d > 0) {
          zoomAt(Math.max(1, Math.min(6, pinch.s * (d / pinch.d))),
                 (a.x + c.x) / 2, (a.y + c.y) / 2);
        }
        return;
      }
      if (sc > 1 && last) {
        e.preventDefault();
        tx += e.clientX - last.x;
        ty += e.clientY - last.y;
        last = { x: e.clientX, y: e.clientY };
        clamp(); draw();
      }
    });

    ["pointerup", "pointercancel"].forEach(function (nm) {
      box.addEventListener(nm, function (e) {
        if (pts[e.pointerId]) { delete pts[e.pointerId]; nPts = Math.max(0, nPts - 1); }
        if (nPts < 2) pinch = null;
        if (nPts > 0) return;          /* まだ指が残っている。終わっていない */
        last = null;
        var wasMulti = multi, wasMoved = moved;
        multi = false;
        if (nm !== "pointerup") return;
        /* つまんだあとや、指を滑らせたあとは「たたいた」ではない */
        if (wasMulti || wasMoved || Date.now() - downAt > 400) { lastTap = 0; return; }
        /* 2回たたいたら、大きくする・元に戻すを行き来する */
        var now = Date.now();
        if (now - lastTap < 300) {
          lastTap = 0;
          if (sc > 1.02) { sc = 1; tx = 0; ty = 0; draw(); }
          else zoomAt(2.5, e.clientX, e.clientY);
          return;
        }
        lastTap = now;
      });
    });

    /* パソコンでは、ホイールでも大きくできる */
    box.addEventListener("wheel", function (e) {
      e.preventDefault();
      zoomAt(Math.max(1, Math.min(6, sc * (e.deltaY < 0 ? 1.12 : 1 / 1.12))), e.clientX, e.clientY);
    }, { passive: false });

    function onKey(e) { if (e.key === "Escape") close(); }
    document.addEventListener("keydown", onKey);
    lensOff = function () { document.removeEventListener("keydown", onKey); };
  }

  /* ============================================================
     ボード
     ------------------------------------------------------------
     フォルダを跨いで、1枚の紙に写真を貼っていく台。
     位置も大きさも「紙に対する割合」で持つので、
     あとから紙の大きさや向きを変えても、貼った並びは崩れない。
     ============================================================ */
  /* ============================================================
     切り方（ボードに貼った1枚だけの見せ方）
     ------------------------------------------------------------
     元の写真には指一本触れない。「どこを、どれだけ寄って見せるか」
     という記録をカードの側に持つだけ。だから同じ写真を、
     ボードAでは正方形、ボードBでは元のまま、ということができる。
     やめればいつでも元の形に戻る。

       r … 枠の縦横比（幅÷高さ）。0 なら写真そのままの形
       s … 寄り。1 が「枠にちょうど収まる」。大きいほど寄る
       x … 枠のまん中から、左右にどれだけずらすか（枠の幅に対する割合）
       y … 同じく上下
     ============================================================ */
  function cutOf(c) {
    var t = c && c.cut;
    if (!t) return null;
    var z = Number(t.s) || 1;
    var r = Number(t.r) || 0;
    var x = Number(t.x) || 0, y = Number(t.y) || 0;
    /* 何も変えていないのと同じなら、切っていないことにする */
    if (!r && z <= 1.001 && !x && !y) return null;
    return { r: r, s: Math.max(1, z), x: x, y: y };
  }
  /* 写真そのものの縦横比 */
  function photoRatio(it) {
    return (it && it.w && it.h) ? (it.w / it.h) : 1;
  }
  /* 枠の縦横比。切っていなければ写真のまま */
  function cardRatio(it, c) {
    var t = cutOf(c);
    return (t && t.r) ? t.r : photoRatio(it);
  }
  /* 枠を埋める大きさ。寄りのぶんまで込みで、枠に対する％で返す */
  function cutFill(it, t) {
    var sr = photoRatio(it), r = t.r || sr, iw, ih;
    if (sr >= r) { ih = 100; iw = (sr / r) * 100; }
    else { iw = 100; ih = (r / sr) * 100; }
    return { w: iw * t.s, h: ih * t.s, r: r };
  }
  /* 枠の中で、写真をどの大きさ・どの位置に置くか。すべて枠に対する％ */
  function cutPlace(it, c) {
    var t = cutOf(c);
    if (!t) return null;
    var f = cutFill(it, t);
    return { w: f.w, h: f.h, left: 50 + t.x * 100 - f.w / 2, top: 50 + t.y * 100 - f.h / 2, r: f.r };
  }
  /* 枠に隙間ができるところまでは、ずらさせない */
  function cutClamp(it, c) {
    var t = cutOf(c);
    if (!t || !c.cut) return;
    var f = cutFill(it, t);
    var mx = Math.max(0, (f.w - 100) / 2) / 100;
    var my = Math.max(0, (f.h - 100) / 2) / 100;
    c.cut.x = Math.max(-mx, Math.min(mx, Number(c.cut.x) || 0));
    c.cut.y = Math.max(-my, Math.min(my, Number(c.cut.y) || 0));
  }
  function r3(v) { return Math.round(v * 1000) / 1000; }
  /* カードの中身。切っていれば、枠からはみ出したぶんは見えない */
  function cardInner(it, src, c) {
    if (!src) return '<span class="cardgone">写真がありません</span>';
    var p = cutPlace(it, c);
    if (!p) return '<img src="' + src + '" alt="" draggable="false">';
    return '<img src="' + src + '" alt="" draggable="false" style="position:absolute;max-width:none;'
      + "width:" + r3(p.w) + "%;height:" + r3(p.h) + "%;left:" + r3(p.left) + "%;top:" + r3(p.top) + '%">';
  }
  /* 枠そのものの指定。切っているときだけ、形を決め打ちする */
  function cardFrame(it, c) {
    if (!cutOf(c)) return "";
    return "aspect-ratio:" + r3(cardRatio(it, c)) + ";";
  }

  /* ============================================================
     文字のカード
     ------------------------------------------------------------
     写真と同じ「紙に貼ったもの」として扱う。置きかた（x・y・幅・傾き）は
     写真とまったく同じ決まりなので、動かすところは作り直さずに済む。
     違うのは中身だけ。

     文字の大きさは「紙の幅に対する割合」で持つ。画面の大きさや
     紙の種類が変わっても、刷ったときの見た目が変わらない。
     ============================================================ */
  function isText(c) { return !!c && c.kind === "text"; }

  var TXCOL = [
    { k: "ink",   t: "すみ",   c: "#1C1D1F" },
    { k: "white", t: "白",     c: "#FFFFFF" },
    { k: "mark",  t: "朱",     c: "#C2453A" },
    { k: "gray",  t: "うすずみ", c: "#7A7E7C" }
  ];
  function txColor(c) {
    var k = (c && c.color) || "ink";
    for (var i = 0; i < TXCOL.length; i++) if (TXCOL[i].k === k) return TXCOL[i].c;
    return TXCOL[0].c;
  }
  var TXALIGN = [
    { k: "left", t: "左" }, { k: "center", t: "中" }, { k: "right", t: "右" }
  ];
  /* 文字の大きさ。紙の幅に対する割合で持つ */
  var TXSIZE = { min: 0.015, max: 0.14, def: 0.045 };
  function txSize(c) {
    var v = Number(c && c.size) || TXSIZE.def;
    return Math.max(TXSIZE.min, Math.min(TXSIZE.max, v));
  }
  /* 刷るときにも同じ書体で出したい。canvas にもそのまま渡せる並び。
     名前は一重引用符でくくる。style="..." の中に入れるので、
     二重引用符だと属性がそこで切れてしまう */
  function txFamily(c) {
    return (c && c.face === "gothic")
      ? "'Zen Kaku Gothic New', 'Hiragino Sans', system-ui, sans-serif"
      : "'Zen Old Mincho', 'Hiragino Mincho ProN', 'Yu Mincho', serif";
  }
  function txInner(c) {
    var t = String(c.text || "");
    return '<span class="txin" style="font-size:calc(var(--pw, 360px) * ' + r3(txSize(c)) + ");"
      + "text-align:" + ((c.align === "center" || c.align === "right") ? c.align : "left") + ";"
      + "color:" + txColor(c) + ";"
      + "font-weight:" + (c.bold ? 700 : 400) + ";"
      + "font-family:" + txFamily(c) + '">'
      + (t ? esc(t).replace(/\n/g, "<br>") : '<i class="txempty">文字を入れてください</i>')
      + "</span>";
  }

  var PAPER = {
    a4:   { w: 210, h: 297, name: "A4" },
    a3:   { w: 297, h: 420, name: "A3" },
    a2:   { w: 420, h: 594, name: "A2" },
    /* 決まった判型に当てはまらないとき。幅と高さをミリで持つ */
    free: { w: 210, h: 210, name: "自由" }
  };
  var LAY = [
    { k: "p",  name: "縦" },
    { k: "l",  name: "横" },
    { k: "sq", name: "正方形" }
  ];
  var FREE_MIN = 20, FREE_MAX = 2000;
  function freeMm(v, def) {
    var n = Math.round(Number(v) || 0);
    if (!n) return def;
    return Math.max(FREE_MIN, Math.min(FREE_MAX, n));
  }
  /* 紙の実寸（mm）。向きで入れ替える。正方形は短いほうに合わせる。
     「自由」は入れた寸法をそのまま使うので、向きの入れ替えはしない */
  function paperSize(b) {
    if (b && b.paper === "free") {
      return { w: freeMm(b.pw, 210), h: freeMm(b.ph, 210) };
    }
    var p = PAPER[(b && b.paper) || "a4"] || PAPER.a4;
    if (b && b.lay === "l") return { w: p.h, h: p.w };
    if (b && b.lay === "sq") return { w: p.w, h: p.w };
    return { w: p.w, h: p.h };
  }
  function paperName(b) {
    var s = paperSize(b);
    if (b && b.paper === "free") return "自由（" + s.w + "×" + s.h + "mm）";
    var p = PAPER[(b && b.paper) || "a4"] || PAPER.a4;
    var l = LAY.filter(function (x) { return x.k === ((b && b.lay) || "p"); })[0];
    return p.name + "・" + (l ? l.name : "縦") + "（" + s.w + "×" + s.h + "mm）";
  }

  var boards = [];
  var curBoard = null, boardSel = "";
  /* 複数選んでいるときの写真。最初の1枚が「基準」で、ほかをそれに合わせる */
  var boardMulti = [];

  /* ボードは何ページでも持てる。
     前の版は1枚ぶんを cards に直接持っていたので、
     開いたときに1ページ目として引き取る */
  function pagesOf(b) {
    if (!b.pages || !b.pages.length) {
      b.pages = [{ id: uid(), cards: (b.cards || []).slice() }];
      delete b.cards;
    }
    return b.pages;
  }
  /* 全ページを合わせた枚数。棚の札と上の帯に出す */
  /* 選んでいる写真が、どのページのどれか。
     ページが縦に並ぶので、ページ番号だけでは決まらない */
  function selOf(b) {
    var out = null;
    pagesOf(b).forEach(function (pg, n) {
      (pg.cards || []).forEach(function (c, i) {
        if (c.id === boardSel) out = { page: pg, n: n, i: i, card: c };
      });
    });
    return out;
  }

  /* いま画面のまん中にいちばん近いページ。
     縦に送って見ているので、「いま見ているページ」がそれ */
  function shownPage(b) {
    var ps = pagesOf(b), best = ps.length - 1, near = Infinity;
    var mid = window.innerHeight / 2;
    Array.prototype.forEach.call(document.querySelectorAll(".paper[data-page]"), function (el) {
      var r = el.getBoundingClientRect();
      var d = Math.abs((r.top + r.bottom) / 2 - mid);
      if (d < near) { near = d; best = Number(el.getAttribute("data-page")); }
    });
    return ps[best] || ps[ps.length - 1];
  }

  /* 「枚」は写真の数。文字は枚数に混ぜない。
     混ぜると、2枚しか貼っていないのに3枚と出て、数が合わなくなる */
  function boardCount(b) {
    var n = 0;
    pagesOf(b).forEach(function (pg) {
      (pg.cards || []).forEach(function (c) { if (!isText(c)) n++; });
    });
    return n;
  }
  function boardWords(b) {
    var n = 0;
    pagesOf(b).forEach(function (pg) {
      (pg.cards || []).forEach(function (c) { if (isText(c)) n++; });
    });
    return n;
  }
  /* 棚などに出す「1 ページ · 2 枚 · 文字 1」 */
  function boardSub(b) {
    var s = pagesOf(b).length + " ページ · " + boardCount(b) + " 枚";
    var w = boardWords(b);
    return w ? (s + " · 文字 " + w) : s;
  }

  /* 目安の線。紙の横幅を8つに割った幅を1ますとし、
     縦もその幅で割る。こうするとます目が正方形になる */
  var GRIDN = 8;
  var GRIDS = [
    { k: "",     name: "線なし", n: GRIDN },
    { k: "v",    name: "縦",     n: GRIDN },
    { k: "h",    name: "横",     n: GRIDN },
    { k: "both", name: "格子 大", n: GRIDN },
    { k: "fine", name: "格子 小", n: GRIDN * 2 }
  ];
  function gridOf(b) {
    var k = (b && b.grid) || "";
    return GRIDS.filter(function (x) { return x.k === k; })[0] || GRIDS[0];
  }
  /* 紙に対する割合での、ます目の幅と高さ。
     吸い付きも、いま出している線の細かさに合わせる */
  function gridStep(b) {
    var sz = paperSize(b);
    var gx = 1 / gridOf(b).n;
    return { x: gx, y: (sz.w * gx) / sz.h };
  }
  /* 吸い付き。近い線があればそこへ寄せる。
     強すぎると置きたいところに置けないので、1ますの1/4まで */
  function snapTo(v, step) {
    var near = Math.round(v / step) * step;
    return Math.abs(near - v) < step / 4 ? near : v;
  }

  function boardById(id) {
    for (var i = 0; i < boards.length; i++) if (boards[i].id === id) return boards[i];
    return null;
  }
  /* ============================================================
     戻す・進める
     ------------------------------------------------------------
     ボードを開いているあいだだけ覚えておく。中身まるごとの控えを
     積んでいく形にした。1枚の紙に乗るものはたかが知れているので、
     何をどう変えたかを細かく記録するより、こちらのほうが確かで短い。
     ============================================================ */
  var undoPile = [], redoPile = [], undoBase = null, UNDO_MAX = 40;
  function boardSnap(b) {
    return JSON.stringify({ pages: pagesOf(b), paper: b.paper, lay: b.lay,
                            pw: b.pw, ph: b.ph, grid: b.grid, snap: b.snap });
  }
  /* ボードを開いたとき、履歴を引き直す */
  function undoStart(b) {
    undoPile = []; redoPile = [];
    undoBase = b ? boardSnap(b) : null;
  }
  function undoApply(b, snap) {
    var o = JSON.parse(snap);
    b.pages = o.pages;
    b.paper = o.paper; b.lay = o.lay; b.pw = o.pw; b.ph = o.ph;
    b.grid = o.grid; b.snap = o.snap;
    delete b.cards;
  }
  function canUndo() { return undoPile.length > 0; }
  function canRedo() { return redoPile.length > 0; }
  function undoStep(b, back) {
    var from = back ? undoPile : redoPile;
    var to = back ? redoPile : undoPile;
    if (!from.length) return;
    to.push(boardSnap(b));
    undoApply(b, from.pop());
    undoBase = boardSnap(b);
    boardSel = "";
    /* 履歴をたどった結果も残す。閉じて開き直しても、そこが続きになる */
    DB.put("boards", b).then(function () {
      var i = -1;
      for (var k = 0; k < boards.length; k++) if (boards[k].id === b.id) i = k;
      if (i < 0) boards.push(b); else boards[i] = b;
      paint();
    }).catch(function (e) { toast(why(e), true); });
  }

  function saveBoard(b, after) {
    pagesOf(b);
    /* 変える前の姿を積む。同じ中身なら積まない（押しただけのとき） */
    var now = boardSnap(b);
    if (undoBase !== null && undoBase !== now) {
      undoPile.push(undoBase);
      if (undoPile.length > UNDO_MAX) undoPile.shift();
      redoPile = [];
    }
    undoBase = now;
    DB.put("boards", b).then(function () {
      var i = -1;
      for (var k = 0; k < boards.length; k++) if (boards[k].id === b.id) i = k;
      if (i < 0) boards.push(b); else boards[i] = b;
      if (after) after();
    }).catch(function (e) { toast(why(e), true); });
  }

  /* 棚の＋。フォルダとボードのどちらを作るか */
  function makeMenu() {
    sheet('<div class="panel-head"><h3>新しく作る</h3>'
      + '<button class="iconbtn" id="mkNo" aria-label="閉じる"><svg><use href="#i-x"/></svg></button></div>'
      + '<div class="panel-body"><div class="stack">'
      + '<button class="rowbtn" id="mkEx"><div><b>フォルダ</b>'
      + "<span>ひとつの出来事ごとに1つ。写真・録音・メモを放り込みます</span></div>"
      + '<svg><use href="#i-folder"/></svg></button>'
      + '<button class="rowbtn" id="mkBd"><div><b>クリップボード</b>'
      + "<span>フォルダを跨いで、1枚の紙に写真を貼っていきます</span></div>"
      + '<svg><use href="#i-grid"/></svg></button>'
      + "</div></div>", "dialog");
    $("mkNo").onclick = closeSheet;
    $("mkEx").onclick = function () { closeSheet(); newExDialog(); };
    $("mkBd").onclick = function () { closeSheet(); boardDialog(null); };
  }

  /* 新しく作る・設定を変える */
  function boardDialog(b) {
    var mk = !b;
    var e = b || { id: "", name: "", paper: "a4", lay: "p", cards: [] };
    var pick = { paper: e.paper || "a4", lay: e.lay || "p",
                 pw: freeMm(e.pw, 210), ph: freeMm(e.ph, 210) };

    function seg(name, list, cur, key) {
      return '<div class="field"><div class="label">' + esc(name) + "</div>"
        + '<div class="segrow">' + list.map(function (x) {
          return '<button class="seg" data-' + key + '="' + x.k + '" aria-pressed="'
            + (x.k === cur) + '">' + esc(x.name) + "</button>";
        }).join("") + "</div></div>";
    }

    sheet('<div class="panel-head"><h3>' + (mk ? "新しいクリップボード" : "クリップボードの設定") + "</h3>"
      + '<button class="iconbtn" id="bdNo" aria-label="やめる"><svg><use href="#i-x"/></svg></button></div>'
      + '<div class="panel-body"><div class="stack">'
      + '<div class="field"><label class="label" for="bdName">名前</label>'
      + '<input class="inp" id="bdName" value="' + esc(e.name) + '" placeholder="参考クリップボード"></div>'
      + seg("紙の大きさ", Object.keys(PAPER).map(function (k) { return { k: k, name: PAPER[k].name }; }), pick.paper, "paper")
      /* 「自由」のときだけ出す。判型に当てはまらない誌面に合わせるため */
      + '<div class="field" id="bdFree" hidden><div class="label">幅と高さ（mm）</div>'
      + '<div class="mmrow">'
      + '<input class="inp" id="bdW" type="number" inputmode="numeric" min="' + FREE_MIN + '" max="' + FREE_MAX + '" value="' + pick.pw + '">'
      + '<span class="mmx">×</span>'
      + '<input class="inp" id="bdH" type="number" inputmode="numeric" min="' + FREE_MIN + '" max="' + FREE_MAX + '" value="' + pick.ph + '">'
      + "</div>"
      + '<div class="hintline">' + FREE_MIN + "〜" + FREE_MAX + "mm。向きは、幅と高さの入れ方で決まります</div></div>"
      + seg("向き", LAY, pick.lay, "lay")
      + '<div class="hintline" id="bdSize"></div>'
      + '<button class="cta" id="bdOk" style="width:100%">' + (mk ? "つくる" : "直す") + "</button>"
      + (mk ? "" : '<button class="danger" id="bdDel" style="width:100%">このクリップボードを削除</button>')
      + "</div></div>", "dialog");

    noAutofill($("panel"));
    function sizeLine() {
      var free = pick.paper === "free";
      $("bdFree").hidden = !free;
      /* 「自由」のときは、向きを選ぶ意味がない。幅と高さで決まる */
      var lay = $("panel").querySelector('[data-lay="p"]');
      if (lay && lay.parentNode && lay.parentNode.parentNode) {
        lay.parentNode.parentNode.hidden = free;
      }
      $("bdSize").textContent = "紙は "
        + paperName({ paper: pick.paper, lay: pick.lay, pw: pick.pw, ph: pick.ph })
        + "。あとから変えても、貼った並びは崩れません。";
    }
    ["bdW", "bdH"].forEach(function (k) {
      var el = $(k);
      if (!el) return;
      el.oninput = function () {
        pick[k === "bdW" ? "pw" : "ph"] = freeMm(this.value, 210);
        sizeLine();
      };
    });
    sizeLine();

    function wire(key) {
      Array.prototype.forEach.call($("panel").querySelectorAll("[data-" + key + "]"), function (bt) {
        bt.onclick = function () {
          pick[key] = bt.getAttribute("data-" + key);
          Array.prototype.forEach.call($("panel").querySelectorAll("[data-" + key + "]"), function (x) {
            x.setAttribute("aria-pressed", String(x === bt));
          });
          sizeLine();
        };
      });
    }
    wire("paper"); wire("lay");

    $("bdNo").onclick = closeSheet;
    $("bdOk").onclick = function () {
      var nm = ($("bdName").value || "").trim() || "名前のないクリップボード";
      if (mk) {
        var rec = { id: uid(), name: nm, paper: pick.paper, lay: pick.lay,
                    pw: pick.pw, ph: pick.ph,
                    pages: [{ id: uid(), cards: [] }], createdAt: Date.now() };
        saveBoard(rec, function () { closeSheet(); openBoard(rec.id); });
      } else {
        e.name = nm; e.paper = pick.paper; e.lay = pick.lay;
        e.pw = pick.pw; e.ph = pick.ph;
        saveBoard(e, function () { closeSheet(); paint(); });
      }
    };
    var dl = $("bdDel");
    if (dl) dl.onclick = function () { killBoard(e); };
  }

  /* ボードを開く */
  function openBoard(id) {
    var b = boardById(id);
    if (!b) return Promise.resolve();
    picking = false; picked = {};
    screen = "board"; curBoard = id; boardSel = ""; boardMulti = [];
    /* 開くたびに履歴は引き直す。ここから先の手だけを戻せる */
    undoStart(b);
    boardZoom = 1;
    clearSearch();
    dropUrls(); items = [];
    return DB.all("items").then(function (all) { browseAll = all; }, function () {})
      .then(function () { paint(); });
  }

  /* 貼ってある写真の実体を用意してから描く */
  function paintBoard(stage, seq) {
    var b = boardById(curBoard);
    if (!b) { goShelf(); return; }
    var ps = pagesOf(b);
    var need = [];
    ps.forEach(function (pg) {
      (pg.cards || []).forEach(function (c) {
        var it = anyItem(c.itemId);
        if (it) need.push(it.blobId || it.thumbId);
      });
    });

    ensureUrls(need).then(function () {
      if (seq !== paintSeq) return;
      var sz = paperSize(b);
      /* ページは縦に並べる。次のページへは、そのまま下に送るだけ */
      var out = "";
      ps.forEach(function (pg, n) {
        out += '<div class="pagehead"><span>' + (n + 1) + " ページ目</span>"
          + (ps.length > 1 ? '<button class="bad" data-pgdel="' + n + '">消す</button>' : "")
          + "</div>"
          + '<div class="boardwrap">'
          + '<div class="paper" data-page="' + n + '" style="aspect-ratio:' + sz.w + "/" + sz.h + '">';
        (pg.cards || []).forEach(function (c, i) {
          var it = isText(c) ? null : anyItem(c.itemId);
          var src = it ? urlCache[it.blobId || it.thumbId] : "";
          out += '<div class="card' + (c.id === boardSel || boardMulti.indexOf(c.id) >= 0 ? " sel" : "")
            + (boardMulti.length && boardMulti[0] === c.id ? " base" : "")
            + (isText(c) ? " tx" : (cutOf(c) ? " cut" : "")) + (c.lock ? " locked" : "")
            + '" data-card="' + esc(c.id) + '"'
            + ' style="left:' + (c.x * 100) + "%;top:" + (c.y * 100) + "%;width:" + (c.w * 100) + "%;"
            + (isText(c) ? "" : cardFrame(it, c))
            + "transform:translate(-50%,-50%) rotate(" + (c.rot || 0) + 'deg);z-index:' + (i + 1) + '">'
            + (isText(c) ? txInner(c) : cardInner(it, src, c))
            + (c.lock ? '<span class="lockmark"><svg><use href="#i-lock"/></svg></span>' : "")
            + "</div>";
        });
        out += "</div></div>";
      });
      out += '<button class="pgadd" id="pgAdd">＋ ページを足す</button>';
      stage.innerHTML = out;

      ps.forEach(function (pg, n) {
        var el = stage.querySelector('.paper[data-page="' + n + '"]');
        if (el) { paintGrid(b, el); wireBoard(b, pg, el); }
      });
      /* 文字の大きさは紙の幅から決まる。実寸を測って配っておく */
      setZoom(boardZoom, b);
      sizeText();
      wirePager(b);
      paintFix(b);
    });
  }

  /* ============================================================
     紙を大きくして見る
     ------------------------------------------------------------
     細かいところを触るときに、紙が画面の幅そのままだと小さすぎる。
     横にはみ出したぶんは、そのまま横に送って見る。
     開いているあいだだけの話なので、ボードには書き込まない。
     ============================================================ */
  var boardZoom = 1, BZ = { min: 1, max: 4 };
  function setZoom(v, b) {
    boardZoom = Math.max(BZ.min, Math.min(BZ.max, Math.round(v * 100) / 100));
    var st = document.querySelector("main");
    if (st) st.style.setProperty("--bz", boardZoom);
    sizeText();
    var z = $("bdZoom");
    if (z) z.textContent = Math.round(boardZoom * 100) + "%";
  }
  function zoomSheet(b) {
    sheet('<div class="panel-head"><h3>紙の大きさ</h3>'
      + '<button class="iconbtn ok" id="bzOk" aria-label="閉じる"><svg><use href="#i-check"/></svg></button></div>'
      + '<div class="panel-body"><div class="stack">'
      + '<div class="field"><label class="label" for="bzR">'
      + '大きさ <span id="bzN">' + Math.round(boardZoom * 100) + "%</span></label>"
      + '<input type="range" id="bzR" min="100" max="400" step="5" value="'
      + Math.round(boardZoom * 100) + '" style="width:100%"></div>'
      + '<div class="segrow" id="bzQuick"></div>'
      + '<div class="hintline">大きくすると、はみ出したぶんは横に送って見られます。'
      + "指2本で紙の何もないところをつまんでも変えられます。"
      + "刷る大きさは変わりません。</div>"
      + "</div></div>", "dialog");
    $("bzQuick").innerHTML = [100, 150, 200, 300, 400].map(function (n) {
      return '<button class="seg" data-bz="' + n + '">' + n + "%</button>";
    }).join("");
    function sync() {
      var n = Math.round(boardZoom * 100);
      if ($("bzN")) $("bzN").textContent = n + "%";
      if ($("bzR")) $("bzR").value = String(n);
      Array.prototype.forEach.call(document.querySelectorAll("[data-bz]"), function (bt) {
        bt.setAttribute("aria-pressed", String(Number(bt.getAttribute("data-bz")) === n));
      });
    }
    $("bzR").oninput = function () { setZoom(Number(this.value) / 100, b); sync(); };
    Array.prototype.forEach.call(document.querySelectorAll("[data-bz]"), function (bt) {
      bt.onclick = function () { setZoom(Number(bt.getAttribute("data-bz")) / 100, b); sync(); };
    });
    $("bzOk").onclick = closeSheet;
    sync();
  }

  /* 紙の実寸を、その紙の中へ配る。
     文字の大きさは「紙の幅に対する割合」なので、これが無いと決まらない。
     窓の大きさが変わるたびに測り直す */
  function sizeText() {
    Array.prototype.forEach.call(document.querySelectorAll(".paper[data-page]"), function (el) {
      el.style.setProperty("--pw", Math.round(el.clientWidth) + "px");
    });
    Array.prototype.forEach.call(document.querySelectorAll(".bdpaper"), function (el) {
      el.style.setProperty("--pw", Math.round(el.clientWidth) + "px");
    });
  }
  var sizeTimer = null;
  window.addEventListener("resize", function () {
    clearTimeout(sizeTimer);
    sizeTimer = setTimeout(function () { sizeText(); paintTopBar(); }, 120);
  });

  /* 画面の足もとが、何にどれだけ塞がれているか。
     ・狭い画面：メニューの帯（広告も、その帯の中にいる）
     ・広い画面：メニューは左の袖へ移っているので、塞いでいるのは広告だけ */
  function footSpace() {
    var dock = document.querySelector(".dock");
    var dr = dock ? dock.getBoundingClientRect() : null;
    if (!dr) return 92;
    if (dr.height > dr.width) {          /* 縦長なら左の袖 */
      var ad = $("adSlot");
      if (!ad || ad.hidden) return 0;
      return Math.round(ad.getBoundingClientRect().height);
    }
    return Math.round(dr.height);
  }

  /* 下の帯。いつも同じ高さで、同じところに居る。
     高さが変わると画面が跳ねるので、2行ぶんを決め打ちで取る */
  function paintFix(b) {
    var el = $("boardFix");
    if (!el) {
      el = document.createElement("div");
      el.className = "boardfix";
      el.id = "boardFix";
      document.body.appendChild(el);
    }
    el.innerHTML = '<div class="boardtools" id="boardTools"></div>'
      + '<div class="boardbar" id="boardBar"></div>';
    el.style.bottom = footSpace() + "px";
    paintTools(b);
    paintBoardBar(b);
    /* 帯の裏に紙や「ページを足す」が隠れないよう、
       実際の高さを測って、そのぶん下を空ける */
    var m = document.querySelector("main");
    if (m) m.style.paddingBottom = (Math.round(el.getBoundingClientRect().height) + 16) + "px";
  }
  function dropFix() {
    var el = $("boardFix");
    if (el) el.remove();
    var m = document.querySelector("main");
    if (m) m.style.paddingBottom = "";
  }

  function wirePager(b) {
    var ps = pagesOf(b);
    var ad = $("pgAdd");
    if (ad) ad.onclick = function () {
      ps.push({ id: uid(), cards: [] });
      boardSel = "";
      saveBoard(b, function () {
        paint();
        /* 足したページまで送る。下にできたものを探させない */
        setTimeout(function () {
          var el = document.querySelector('.paper[data-page="' + (ps.length - 1) + '"]');
          if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
        }, 60);
        toast(ps.length + " ページになりました");
      });
    };
    Array.prototype.forEach.call(document.querySelectorAll("[data-pgdel]"), function (bt) {
      bt.onclick = function () {
        var n = Number(bt.getAttribute("data-pgdel"));
        askYesNo({
          title: (n + 1) + " ページ目を消す",
          body: "このページに貼ってあるものだけを消します。写真そのものはフォルダに残ります。",
          ok: "消す"
        }, function () {
          ps.splice(n, 1);
          boardSel = "";
          saveBoard(b, function () { paint(); toast("消しました"); });
        });
      };
    });
  }

  /* 目安の線は紙の背景として描く。書き出した絵には出ない */
  function paintGrid(b, paper) {
    if (!paper) return;
    var g = b.grid || "";
    if (!g) { paper.style.backgroundImage = ""; return; }
    var st = gridStep(b);
    /* 細かいほうは線を薄くする。濃いままだと面が灰色に見えてしまう */
    var line = g === "fine" ? "rgba(34,64,58,.10)" : "rgba(34,64,58,.14)";
    var bits = [], size = [];
    if (g === "v" || g === "both" || g === "fine") {
      bits.push("repeating-linear-gradient(to right, " + line + " 0 1px, transparent 1px "
        + (st.x * 100) + "%)");
      size.push("100% 100%");
    }
    if (g === "h" || g === "both" || g === "fine") {
      bits.push("repeating-linear-gradient(to bottom, " + line + " 0 1px, transparent 1px "
        + (st.y * 100) + "%)");
      size.push("100% 100%");
    }
    paper.style.backgroundImage = bits.join(",");
    paper.style.backgroundSize = size.join(",");
  }

  function allPapers() { return document.querySelectorAll(".paper[data-page]"); }
  function paintGrids(b) {
    Array.prototype.forEach.call(allPapers(), function (el) { paintGrid(b, el); });
  }

  function paintTools(b) {
    var el = $("boardTools");
    if (!el) return;
    var g = b.grid || "";
    var now = gridOf(b);
    el.innerHTML = '<button id="bdUndo" class="turn" aria-label="戻す" title="戻す"'
      + (canUndo() ? "" : " disabled") + ">↶</button>"
      + '<button id="bdRedo" class="turn" aria-label="進める" title="進める"'
      + (canRedo() ? "" : " disabled") + ">↷</button>"
      + '<button id="bdZoom" aria-label="大きさ" title="紙の大きさ">' + Math.round(boardZoom * 100) + "%</button>"
      + '<button id="bdGrid"><span class="bk' + (g === "fine" ? " fine" : "") + '"></span>'
      + esc(now.name) + "</button>"
      + '<button id="bdSnap" aria-pressed="' + (!!b.snap) + '">吸い付き</button>'
      + '<span style="flex:1 1 auto"></span>'
      + '<button id="bdPdf" class="go">PDFにする</button>';
    $("bdUndo").onclick = function () { undoStep(b, true); };
    $("bdRedo").onclick = function () { undoStep(b, false); };
    $("bdZoom").onclick = function () { zoomSheet(b); };
    /* 押すたびに、線なし→縦→横→格子と回る。1タップで変えられる */
    $("bdGrid").onclick = function () {
      var i = 0;
      GRIDS.forEach(function (x, n) { if (x.k === g) i = n; });
      b.grid = GRIDS[(i + 1) % GRIDS.length].k;
      saveBoard(b, function () { paintGrids(b); paintTools(b); });
    };
    $("bdSnap").onclick = function () {
      b.snap = !b.snap;
      saveBoard(b, function () { paintTools(b); toast(b.snap ? "線に吸い付きます" : "吸い付きをやめました"); });
    };
    $("bdPdf").onclick = function () { pdfSheet(b); };
  }

  function paintBoardBar(b) {
    var bar = $("boardBar");
    if (!bar) return;
    var hit = selOf(b), c = hit && hit.card;
    if (boardMulti.length) {
      bar.innerHTML = (boardMulti.length < 2
          ? '<span class="bdhint">合わせたい写真を押す</span>'
          : '<span class="bdhint">' + boardMulti.length + "枚</span>"
            + '<button data-bm="w">幅をそろえる</button>'
            + '<button data-bm="h">高さをそろえる</button>')
        + '<button data-bm="end">やめる</button>';
      Array.prototype.forEach.call(bar.querySelectorAll("[data-bm]"), function (bt) {
        bt.onclick = function () {
          var k = bt.getAttribute("data-bm");
          if (k === "end") { boardMulti = []; boardSel = ""; paintStage(); return; }
          alignSize(b, k);
        };
      });
      return;
    }
    /* 固定しているものは、鍵を外すか、文字を直すかだけ */
    if (c && c.lock) {
      bar.innerHTML = '<button data-bd="lock" class="turn on" aria-label="固定を外す" title="固定を外す">'
        + '<svg class="lk"><use href="#i-lock"/></svg></button>'
        + (isText(c) ? '<button data-bd="edit">編集</button>' : "");
      Array.prototype.forEach.call(bar.querySelectorAll("[data-bd]"), function (bt) {
        bt.onclick = function () { boardAct(b, bt.getAttribute("data-bd")); };
      });
      return;
    }
    bar.innerHTML = c
      /* 帯は横に1列しかない。字数を増やすとすぐ端が切れるので、
         言葉は短く、回すところは記号にしてある */
      ? '<button data-bd="lock" class="turn" aria-label="固定する" title="固定する">'
        + '<svg class="lk"><use href="#i-unlock"/></svg></button>'
        + '<button data-bd="back">後ろへ</button>'
        + '<button data-bd="front">前へ</button>'
        + '<button data-bd="left" class="turn" aria-label="左へ回す" title="左へ回す">↺</button>'
        + '<button data-bd="right" class="turn" aria-label="右へ回す" title="右へ回す">↻</button>'
        + (isText(c)
            ? '<button data-bd="edit">編集</button>'
            : '<button data-bd="cut" class="turn' + (cutOf(c) ? " on" : "")
              + '" aria-label="トリミング" title="トリミング"><svg class="lk"><use href="#i-crop"/></svg></button>')
        + '<button data-bd="multi">選択</button>'
        + '<button data-bd="off" class="bad">はずす</button>'
      : '<span class="bdhint">写真を押すと、動かしたり大きさを変えたりできます</span>';
    Array.prototype.forEach.call(bar.querySelectorAll("[data-bd]"), function (bt) {
      bt.onclick = function () { boardAct(b, bt.getAttribute("data-bd")); };
    });
  }

  /* 複数選ぶ：押した写真を足す。もう入っていれば外す */
  function pickMulti(id) {
    if (!boardMulti.length && boardSel) boardMulti = [boardSel];
    var i = boardMulti.indexOf(id);
    if (i >= 0) boardMulti.splice(i, 1); else boardMulti.push(id);
    boardSel = "";
  }

  /* 大きさをそろえる。最初に選んだ1枚（基準）に、ほかを合わせる。
     幅：紙の幅に対する割合（w）をそのまま写す。
     高さ：写真の縦横比から計算する（高さ＝幅÷縦横比）。
     画面に出ている高さを測ると、描き直しの途中でぶれるので使わない */
  function shapeOf(c, el) {
    if (!isText(c)) {
      var it = anyItem(c.itemId), t = cutOf(c);
      if (t && t.r) return t.r;
      if (it && it.w && it.h) return it.w / it.h;
      var im = el && el.querySelector("img");
      if (im && im.naturalWidth && im.naturalHeight) return im.naturalWidth / im.naturalHeight;
    }
    /* 文字のカードは、いま出ている形で見る */
    return el && el.offsetHeight ? el.offsetWidth / el.offsetHeight : 0;
  }
  function alignSize(b, how) {
    if (boardMulti.length < 2) return;
    var byId = {};
    pagesOf(b).forEach(function (pg) { (pg.cards || []).forEach(function (c) { byId[c.id] = c; }); });
    function elOf(id) { return document.querySelector('.card[data-card="' + id + '"]'); }
    var base = byId[boardMulti[0]];
    if (!base) return;
    var rb = shapeOf(base, elOf(base.id));
    var H = rb ? base.w / rb : 0;   /* 基準の高さ（紙の幅に対する割合） */
    boardMulti.slice(1).forEach(function (id) {
      var c = byId[id];
      if (!c || c.lock) return;
      if (how === "w") c.w = base.w;
      else {
        var r = shapeOf(c, elOf(id));
        if (r && H) c.w = H * r;
      }
      c.w = Math.max(0.05, Math.min(1.6, c.w));
    });
    saveBoard(b, function () {
      paint();
      toast(how === "w" ? "幅をそろえました" : "高さをそろえました");
    });
  }

  function boardAct(b, k) {
    var hit = selOf(b);
    if (!hit) return;
    var page = hit.page, i = hit.i, c = hit.card;
    if (k === "lock") {
      c.lock = !c.lock;
      if (!c.lock) delete c.lock;
      saveBoard(b, function () { paint(); toast(c.lock ? "固定しました" : "固定を外しました"); });
      return;
    }
    if (c.lock && k !== "edit") return;
    if (k === "multi") { boardMulti = [c.id]; boardSel = ""; paintStage(); return; }
    if (k === "cut") { cutSheet(b, c); return; }
    if (k === "edit") { textSheet(b, c); return; }
    if (k === "off") { page.cards.splice(i, 1); boardSel = ""; }
    else if (k === "front") { page.cards.splice(i, 1); page.cards.push(c); }
    else if (k === "back") { page.cards.splice(i, 1); page.cards.unshift(c); }
    else if (k === "left") { c.rot = Math.round(((c.rot || 0) - 5) * 10) / 10; }
    else if (k === "right") { c.rot = Math.round(((c.rot || 0) + 5) * 10) / 10; }
    saveBoard(b, function () { paint(); });
  }

  /* ============================================================
     文字を足す・直す
     ------------------------------------------------------------
     文字も「紙に貼ったもの」なので、置きかたは写真とまったく同じ。
     ここで決めるのは中身・大きさ・そろえ・色・太さ・書体だけ。
     ============================================================ */
  function addText(b) {
    var page = shownPage(b);
    var c = {
      id: uid(), kind: "text", text: "",
      x: 0.5, y: 0.5, w: 0.6, rot: 0,
      size: TXSIZE.def, align: "left", color: "ink", bold: false, face: "mincho"
    };
    page.cards.push(c);
    boardSel = c.id;
    saveBoard(b, function () { paint(); textSheet(b, c, true); });
  }

  function textSheet(b, c, fresh) {
    var was = JSON.parse(JSON.stringify(c));

    sheet('<div class="panel-head"><h3>' + (fresh ? "文字を入れる" : "文字を直す") + "</h3>"
      + '<div style="display:flex;gap:8px">'
      + '<button class="iconbtn" id="txNo" aria-label="やめる"><svg><use href="#i-x"/></svg></button>'
      + '<button class="iconbtn ok" id="txOk" aria-label="決める"><svg><use href="#i-check"/></svg></button>'
      + "</div></div>"
      + '<div class="panel-body"><div class="stack">'
      + '<div class="field"><label class="label" for="txText">文字</label>'
      + '<textarea class="ta" id="txText" rows="3" placeholder="見出し、ひとこと、日付など">'
      + esc(c.text || "") + "</textarea></div>"
      + '<div class="txprev" id="txPrev"></div>'
      + '<div class="field"><label class="label" for="txSize">大きさ</label>'
      + '<input type="range" id="txSize" min="' + Math.round(TXSIZE.min * 1000) + '" max="'
      + Math.round(TXSIZE.max * 1000) + '" step="1" style="width:100%"></div>'
      + '<div class="label">そろえ</div><div class="segrow" id="txAlign"></div>'
      + '<div class="label" style="margin-top:8px">色</div><div class="segrow" id="txColor"></div>'
      + '<div class="label" style="margin-top:8px">書体</div><div class="segrow" id="txFace"></div>'
      + '<label class="rowbtn" for="txBold" style="cursor:pointer"><div><b>太くする</b>'
      + "<span>見出しに使うときに</span></div>"
      + '<input type="checkbox" id="txBold"' + (c.bold ? " checked" : "") + "></label>"
      + '<button class="danger" id="txDel" style="width:100%">この文字を消す</button>'
      + "</div></div>", "dialog");

    function draw() {
      var pv = $("txPrev");
      if (pv) {
        /* 下書きは紙の幅ではなく、この枠の幅を基準にする。
           紙に対する割合は変わらないので、刷ったときの見え方と同じ */
        pv.style.setProperty("--pw", Math.round(pv.clientWidth / Math.max(0.05, c.w)) + "px");
        pv.innerHTML = txInner(c);
      }
      var z = $("txSize");
      if (z) z.value = String(Math.round(txSize(c) * 1000));
      [["txAlign", "align"], ["txColor", "color"], ["txFace", "face"]].forEach(function (pair) {
        var box = $(pair[0]);
        if (!box) return;
        Array.prototype.forEach.call(box.querySelectorAll("[data-v]"), function (bt) {
          bt.setAttribute("aria-pressed", String(bt.getAttribute("data-v") === String(c[pair[1]] || "")));
        });
      });
    }

    $("txAlign").innerHTML = TXALIGN.map(function (x) {
      return '<button class="seg" data-v="' + x.k + '">' + esc(x.t) + "</button>";
    }).join("");
    $("txColor").innerHTML = TXCOL.map(function (x) {
      return '<button class="seg" data-v="' + x.k + '">'
        + '<span class="txdot" style="background:' + x.c + '"></span>' + esc(x.t) + "</button>";
    }).join("");
    $("txFace").innerHTML = [{ k: "mincho", t: "明朝" }, { k: "gothic", t: "ゴシック" }]
      .map(function (x) { return '<button class="seg" data-v="' + x.k + '">' + esc(x.t) + "</button>"; }).join("");

    [["txAlign", "align"], ["txColor", "color"], ["txFace", "face"]].forEach(function (pair) {
      Array.prototype.forEach.call($(pair[0]).querySelectorAll("[data-v]"), function (bt) {
        bt.onclick = function () { c[pair[1]] = bt.getAttribute("data-v"); draw(); };
      });
    });
    $("txText").oninput = function () { c.text = this.value; draw(); };
    $("txSize").oninput = function () { c.size = Number(this.value) / 1000; draw(); };
    $("txBold").onchange = function () { c.bold = this.checked; draw(); };

    function drop() {
      var hit = selOf(b);
      if (hit) hit.page.cards.splice(hit.i, 1);
      boardSel = "";
    }
    $("txDel").onclick = function () {
      drop();
      saveBoard(b, function () { closeSheet(); paint(); toast("消しました"); });
    };
    $("txNo").onclick = function () {
      if (fresh) { drop(); saveBoard(b, function () { closeSheet(); paint(); }); return; }
      Object.keys(c).forEach(function (k) { delete c[k]; });
      Object.keys(was).forEach(function (k) { c[k] = was[k]; });
      closeSheet(); paint();
    };
    $("txOk").onclick = function () {
      /* 何も書かずに決めたら、置かない。白い紙に空の箱が残らないように */
      if (!String(c.text || "").trim()) {
        drop();
        saveBoard(b, function () { closeSheet(); paint(); toast("文字が空だったので置きませんでした"); });
        return;
      }
      saveBoard(b, function () { closeSheet(); paint(); });
    };

    draw();
    var ta = $("txText");
    if (ta && fresh) ta.focus();
  }

  /* ============================================================
     切り取りの画面
     ------------------------------------------------------------
     枠の形を選び、中の写真を指で動かし、つまんで寄せる。
     元の写真は作り直さないので、「やめる」でいつでも元の形に戻る。
     ============================================================ */
  function cutSheet(b, c) {
    var it = anyItem(c.itemId);
    if (!it) { toast("この写真が見つかりませんでした。", true); return; }
    /* 触っている間は控えのほうを直し、決めたときに本体へ移す */
    var was = c.cut ? JSON.parse(JSON.stringify(c.cut)) : null;
    if (!c.cut) c.cut = { r: 0, s: 1, x: 0, y: 0 };

    ensureUrls([it.blobId || it.thumbId]).then(function () {
      var src = urlCache[it.blobId || it.thumbId] || "";

      sheet('<div class="panel-head"><h3>トリミング</h3>'
        + '<div style="display:flex;gap:8px">'
        + '<button class="iconbtn" id="ctNo" aria-label="やめる"><svg><use href="#i-x"/></svg></button>'
        + '<button class="iconbtn ok" id="ctOk" aria-label="決める"><svg><use href="#i-check"/></svg></button>'
        + "</div></div>"
        + '<div class="panel-body"><div class="stack">'
        + '<div class="cutwrap"><div class="cutbox" id="ctBox"></div></div>'
        + '<div class="label">枠の形</div>'
        + '<div class="segrow" id="ctCuts"></div>'
        + '<div class="field"><label class="label" for="ctZoom">寄り</label>'
        + '<input type="range" id="ctZoom" min="100" max="300" step="1" style="width:100%">'
        + '<div class="hintline">枠の中を指で動かせます。つまんでも寄せられます</div></div>'
        + '<button class="ghost" id="ctOff" style="width:100%">トリミングをやめて、元の形に戻す</button>'
        + '<div class="hintline">元の写真は切りません。ここで決めるのは'
        + "<b>このクリップボードでの見せ方</b>だけです。同じ写真を別のクリップボードで違う形にできます。</div>"
        + "</div></div>", "dialog");

      function draw() {
        cutClamp(it, c);
        var box = $("ctBox");
        if (!box) return;
        box.style.aspectRatio = r3(cardRatio(it, c));
        box.innerHTML = cardInner(it, src, c)
          || '<img src="' + src + '" alt="">';
        var z = $("ctZoom");
        if (z) z.value = String(Math.round((Number(c.cut.s) || 1) * 100));
        Array.prototype.forEach.call(document.querySelectorAll("[data-cut]"), function (bt) {
          bt.setAttribute("aria-pressed", String(Number(bt.getAttribute("data-cut")) === Number(c.cut.r || 0)));
        });
      }

      $("ctCuts").innerHTML = CUTS.map(function (x) {
        return '<button class="seg" data-cut="' + x.r + '">' + esc(x.t) + "</button>";
      }).join("");
      Array.prototype.forEach.call(document.querySelectorAll("[data-cut]"), function (bt) {
        bt.onclick = function () {
          c.cut.r = Number(bt.getAttribute("data-cut")) || 0;
          draw();
        };
      });

      $("ctZoom").oninput = function () {
        c.cut.s = Math.max(1, Number(this.value) / 100);
        draw();
      };

      /* 枠の中を指でなぞって動かす。2本ならつまんで寄せる */
      var box = $("ctBox");
      var pts = {}, nPts = 0, from = null, pinch = null;
      box.addEventListener("pointerdown", function (e) {
        box.setPointerCapture(e.pointerId);
        pts[e.pointerId] = { x: e.clientX, y: e.clientY };
        nPts++;
        var r = box.getBoundingClientRect();
        if (nPts === 1) from = { x: e.clientX, y: e.clientY, cx: c.cut.x || 0, cy: c.cut.y || 0, w: r.width, h: r.height };
        if (nPts === 2) {
          var k = Object.keys(pts);
          var a = pts[k[0]], d = pts[k[1]];
          pinch = { d: Math.hypot(a.x - d.x, a.y - d.y) || 1, s: Number(c.cut.s) || 1 };
        }
        e.preventDefault();
      });
      box.addEventListener("pointermove", function (e) {
        if (!pts[e.pointerId]) return;
        pts[e.pointerId] = { x: e.clientX, y: e.clientY };
        if (nPts >= 2 && pinch) {
          var k = Object.keys(pts);
          var a = pts[k[0]], d = pts[k[1]];
          var now = Math.hypot(a.x - d.x, a.y - d.y) || 1;
          c.cut.s = Math.max(1, Math.min(3, pinch.s * (now / pinch.d)));
          draw();
          return;
        }
        if (!from) return;
        c.cut.x = from.cx + (e.clientX - from.x) / from.w;
        c.cut.y = from.cy + (e.clientY - from.y) / from.h;
        draw();
      });
      ["pointerup", "pointercancel"].forEach(function (k) {
        box.addEventListener(k, function (e) {
          if (pts[e.pointerId]) { delete pts[e.pointerId]; nPts = Math.max(0, nPts - 1); }
          if (nPts < 2) pinch = null;
          if (!nPts) from = null;
        });
      });

      $("ctOff").onclick = function () {
        delete c.cut;
        saveBoard(b, function () { closeSheet(); paint(); toast("元の形に戻しました"); });
      };
      $("ctNo").onclick = function () {
        if (was) c.cut = was; else delete c.cut;
        closeSheet(); paint();
      };
      $("ctOk").onclick = function () {
        /* 何も変えていないなら、記録そのものを残さない */
        if (!cutOf(c)) delete c.cut;
        saveBoard(b, function () { closeSheet(); paint(); });
      };

      draw();
    }).catch(function (e) { toast(why(e), true); });
  }

  /* 指で動かす・つまんで大きさと傾きを変える */
  function wireBoard(b, page, paper) {
    if (!paper) return;
    var pts = {}, n = 0, node = null, card = null;
    var start = null, moved = false, zoomFrom = null;

    function find(id) {
      var out = null;
      (page.cards || []).forEach(function (c) { if (c.id === id) out = c; });
      return out;
    }
    function put() {
      if (!node || !card) return;
      node.style.left = (card.x * 100) + "%";
      node.style.top = (card.y * 100) + "%";
      node.style.width = (card.w * 100) + "%";
      node.style.transform = "translate(-50%,-50%) rotate(" + (card.rot || 0) + "deg)";
    }

    paper.addEventListener("pointerdown", function (e) {
      var el = e.target.closest("[data-card]");
      pts[e.pointerId] = { x: e.clientX, y: e.clientY };
      n++;
      if (n === 1) {
        node = el; card = el ? find(el.getAttribute("data-card")) : null;
        /* 固定しているものは、押して選べるが、動かせない */
        if (card && card.lock) card = null;
        moved = false;
        var r = paper.getBoundingClientRect();
        start = card ? { x: card.x, y: card.y, w: card.w, rot: card.rot || 0,
                         px: e.clientX, py: e.clientY, bw: r.width, bh: r.height } : null;
        if (el) { try { paper.setPointerCapture(e.pointerId); } catch (x) {} }
      }
      if (n === 2 && card) {
        var k = Object.keys(pts), a = pts[k[0]], c2 = pts[k[1]];
        start.d = Math.hypot(a.x - c2.x, a.y - c2.y);
        start.a = Math.atan2(c2.y - a.y, c2.x - a.x) * 180 / Math.PI;
        start.w0 = card.w; start.r0 = card.rot || 0;
      }
      /* 何もないところを2本でつまんだら、紙そのものを大きくする */
      if (n === 2 && !card) {
        var kk = Object.keys(pts), p1 = pts[kk[0]], p2 = pts[kk[1]];
        zoomFrom = { d: Math.hypot(p1.x - p2.x, p1.y - p2.y) || 1, z: boardZoom };
      }
    });

    paper.addEventListener("pointermove", function (e) {
      if (!pts[e.pointerId]) return;
      /* 何もないところの2本指。紙そのものを大きくする */
      if (!card && zoomFrom && n >= 2) {
        pts[e.pointerId] = { x: e.clientX, y: e.clientY };
        var zk = Object.keys(pts), z1 = pts[zk[0]], z2 = pts[zk[1]];
        var zd = Math.hypot(z1.x - z2.x, z1.y - z2.y) || 1;
        setZoom(zoomFrom.z * (zd / zoomFrom.d), b);
        moved = true;
        e.preventDefault();
        return;
      }
      if (!card || !start) return;
      pts[e.pointerId] = { x: e.clientX, y: e.clientY };
      moved = true;
      if (n >= 2 && start.d) {
        var k = Object.keys(pts), a = pts[k[0]], c2 = pts[k[1]];
        var d = Math.hypot(a.x - c2.x, a.y - c2.y);
        var ang = Math.atan2(c2.y - a.y, c2.x - a.x) * 180 / Math.PI;
        card.w = Math.max(0.05, Math.min(1.6, start.w0 * (d / start.d)));
        card.rot = Math.round((start.r0 + (ang - start.a)) * 10) / 10;
        put();
        return;
      }
      e.preventDefault();
      card.x = start.x + (e.clientX - start.px) / start.bw;
      card.y = start.y + (e.clientY - start.py) / start.bh;
      /* 吸い付きが入っているときは、近い線へ寄せる */
      if (b.snap) {
        var st = gridStep(b);
        card.x = snapTo(card.x, st.x);
        card.y = snapTo(card.y, st.y);
      }
      /* 横は紙の外へ出しきらない。縦は、ほかのページへ運べるよう、
         どこまでも行かせる。放した先に別の紙があれば、そちらへ移す */
      card.x = Math.max(-0.1, Math.min(1.1, card.x));
      paper.classList.add("dragging");
      put();
    });

    ["pointerup", "pointercancel"].forEach(function (nm) {
      paper.addEventListener(nm, function (e) {
        var lastX = e.clientX, lastY = e.clientY;
        if (pts[e.pointerId]) { delete pts[e.pointerId]; n = Math.max(0, n - 1); }
        if (n > 0) return;
        var wasCard = card, had = node, wasZoom = zoomFrom;
        node = null; card = null; start = null; zoomFrom = null;
        paper.classList.remove("dragging");
        if (wasZoom) { moved = false; return; }
        if (!had) {
          if (boardSel || boardMulti.length) { boardSel = ""; boardMulti = []; paintStage(); }
          return;
        }
        if (!moved) {
          var cid = had.getAttribute("data-card");
          /* 複数選ぶ状態のとき（パソコンは Shift を押しながらでも）は、足したり外したり */
          if (boardMulti.length || (e.shiftKey && boardSel && boardSel !== cid)) {
            pickMulti(cid);
          } else {
            boardSel = cid;
          }
          paintStage();
          return;
        }
        if (!wasCard) return;
        /* 指を放したところが別のページの紙なら、そちらへ運ぶ */
        var to = paperUnder(lastX, lastY);
        if (to && to.el !== paper) {
          var i = page.cards.indexOf(wasCard);
          if (i >= 0) page.cards.splice(i, 1);
          var r = to.el.getBoundingClientRect();
          wasCard.x = Math.max(0.02, Math.min(0.98, (lastX - r.left) / r.width));
          wasCard.y = Math.max(0.02, Math.min(0.98, (lastY - r.top) / r.height));
          pagesOf(b)[to.n].cards.push(wasCard);
          saveBoard(b, function () { paint(); toast((to.n + 1) + " ページ目へ移しました"); });
          return;
        }
        /* どこへも運んでいないなら、紙の中へ戻す */
        wasCard.y = Math.max(-0.1, Math.min(1.1, wasCard.y));
        saveBoard(b, function () { paint(); });
      });
    });
  }

  /* その場所にある紙を返す。ページを跨いで運ぶときに使う */
  function paperUnder(x, y) {
    var out = null;
    Array.prototype.forEach.call(document.querySelectorAll(".paper[data-page]"), function (el) {
      var r = el.getBoundingClientRect();
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
        out = { el: el, n: Number(el.getAttribute("data-page")) };
      }
    });
    return out;
  }

  /* 印刷に耐える大きさで描く。画面に出している目安の線は描かない */
  var BOARD_DPI = 150;

  /* 文字を、箱の幅で折り返す。日本語はどこでも折れるので1字ずつ見るが、
     英単語の途中では折らないよう、空白があればそこを優先する */
  function wrapText(g, s, max) {
    var out = [];
    String(s || "").split("\n").forEach(function (para) {
      if (!para) { out.push(""); return; }
      var line = "";
      for (var i = 0; i < para.length; i++) {
        var ch = para[i];
        if (g.measureText(line + ch).width <= max || !line) { line += ch; continue; }
        /* 英字の途中なら、直前の空白まで戻す */
        var cut = /[A-Za-z0-9]/.test(ch) ? line.lastIndexOf(" ") : -1;
        if (cut > 0) { out.push(line.slice(0, cut)); line = line.slice(cut + 1) + ch; }
        else { out.push(line); line = ch; }
      }
      out.push(line);
    });
    return out;
  }
  var TX_LEAD = 1.55;   /* 行と行のあいだ。画面のCSSと同じにする */

  /* 1ページぶんを絵にする。写真は画面用の小さいほうではなく、元の大きさを使う */
  function renderPage(b, page, onStep) {
    var cards = (page.cards || []).filter(function (c) {
      return isText(c) ? String(c.text || "").trim() : anyItem(c.itemId);
    });
    var sz = paperSize(b);
    var W = Math.round(sz.w / 25.4 * BOARD_DPI);
    var H = Math.round(sz.h / 25.4 * BOARD_DPI);
    var need = cards.filter(function (c) { return !isText(c); }).map(function (c) {
      var it = anyItem(c.itemId);
      return it.blobId || it.thumbId;
    });
    /* 書体が届く前に刷ると、画面と違う字で出てしまう */
    var ready = (document.fonts && document.fonts.ready)
      ? document.fonts.ready.catch(function () {}) : Promise.resolve();
    return ready.then(function () { return ensureUrls(need); }).then(function () {
      var cv = document.createElement("canvas");
      cv.width = W; cv.height = H;
      var g = cv.getContext("2d");
      g.fillStyle = "#ffffff";
      g.fillRect(0, 0, W, H);
      var i = 0;
      return new Promise(function (done) {
        (function next() {
          if (i >= cards.length) { done(cv); return; }
          var c = cards[i++];
          if (onStep) onStep(i, cards.length);
          if (isText(c)) {
            /* 画面と同じ置きかたで、同じ書体・同じ行間で刷る */
            var fs = txSize(c) * W;
            var bw = c.w * W;
            g.save();
            g.translate(c.x * W, c.y * H);
            g.rotate((c.rot || 0) * Math.PI / 180);
            g.font = (c.bold ? "700 " : "400 ") + fs + "px " + txFamily(c);
            g.fillStyle = txColor(c);
            g.textBaseline = "alphabetic";
            var lines = wrapText(g, c.text, bw);
            var lh = fs * TX_LEAD;
            var top = -(lines.length * lh) / 2 + (lh - fs) / 2 + fs * 0.82;
            var al = (c.align === "center" || c.align === "right") ? c.align : "left";
            g.textAlign = al === "center" ? "center" : (al === "right" ? "right" : "left");
            var ax = al === "center" ? 0 : (al === "right" ? bw / 2 : -bw / 2);
            lines.forEach(function (ln, k) { g.fillText(ln, ax, top + k * lh); });
            g.restore();
            next();
            return;
          }
          var it = anyItem(c.itemId);
          var src = urlCache[it.blobId || it.thumbId];
          if (!src) { next(); return; }
          var im = new Image();
          im.onload = function () {
            var nw = im.naturalWidth || it.w || 1, nh = im.naturalHeight || it.h || 1;
            var w = c.w * W;
            var t = cutOf(c);
            g.save();
            g.translate(c.x * W, c.y * H);
            g.rotate((c.rot || 0) * Math.PI / 180);
            if (!t) {
              var h = w * (nh / nw);
              g.drawImage(im, -w / 2, -h / 2, w, h);
            } else {
              /* 画面と同じ置きかたを、そのまま紙の大きさで。
                 枠からはみ出したぶんは切り落とす */
              var fr = t.r || (nw / nh);
              var fh = w / fr;
              var sr = nw / nh, iw, ih;
              if (sr >= fr) { ih = fh; iw = fh * sr; }
              else { iw = w; ih = w / sr; }
              iw *= t.s; ih *= t.s;
              g.beginPath();
              g.rect(-w / 2, -fh / 2, w, fh);
              g.clip();
              g.drawImage(im, t.x * w - iw / 2, t.y * fh - ih / 2, iw, ih);
            }
            g.restore();
            next();
          };
          im.onerror = function () { next(); };
          im.src = src;
        })();
      });
    });
  }

  /* ============================================================
     表紙と、出どころの一覧
     ------------------------------------------------------------
     人に渡すときに要るのは「これは何か」と「どこで撮ったものか」。
     紙を1枚ずつ説明しなくて済むよう、前と後ろに足せるようにする。
     どちらも写真を使わないので、作るのは一瞬で終わる。
     ============================================================ */
  function pdfOn(k) { return recall("pdf:" + k) === "1"; }
  function setPdfOn(k, v) { remember("pdf:" + k, v ? "1" : ""); }

  /* 白い紙を1枚用意する。表紙も一覧も、ここから始める */
  function blankPage(b) {
    var sz = paperSize(b);
    var cv = document.createElement("canvas");
    cv.width = Math.round(sz.w / 25.4 * BOARD_DPI);
    cv.height = Math.round(sz.h / 25.4 * BOARD_DPI);
    var g = cv.getContext("2d");
    g.fillStyle = "#ffffff";
    g.fillRect(0, 0, cv.width, cv.height);
    return { cv: cv, g: g, W: cv.width, H: cv.height };
  }
  var PDF_INK = "#1C1D1F", PDF_SUB = "#7A7E7C", PDF_LINE = "#D8DAD6";
  function pdfFace(bold) {
    return (bold ? "700 " : "400 ") + "{S}px 'Zen Old Mincho', 'Hiragino Mincho ProN', 'Yu Mincho', serif";
  }
  function setFont(g, px, bold) { g.font = pdfFace(bold).replace("{S}", Math.round(px)); }

  /* 表紙。ボードの名前と、いつ・何枚かだけ。飾らない */
  function coverPage(b, pages) {
    var p = blankPage(b), g = p.g, W = p.W, H = p.H;
    var pad = Math.round(W * 0.12);
    var n = 0, who = {};
    pages.forEach(function (pg) {
      (pg.cards || []).forEach(function (c) {
        if (isText(c)) return;
        n++;
        var it = anyItem(c.itemId), ex = it && exById(it.exId);
        if (ex && ex.name) who[ex.name] = 1;
      });
    });
    g.textBaseline = "alphabetic";
    g.textAlign = "left";

    /* 名前。長いときは折り返す */
    var big = Math.round(W * 0.075);
    setFont(g, big, true);
    g.fillStyle = PDF_INK;
    var lines = wrapText(g, b.name || "名前のないクリップボード", W - pad * 2);
    var y = Math.round(H * 0.38);
    lines.forEach(function (ln, i) { g.fillText(ln, pad, y + i * big * 1.5); });
    y += lines.length * big * 1.5;

    /* 細い線を1本。ここから下は添え書き */
    y += Math.round(big * 0.7);
    g.strokeStyle = PDF_LINE;
    g.lineWidth = Math.max(1, Math.round(W * 0.0012));
    g.beginPath(); g.moveTo(pad, y); g.lineTo(W - pad, y); g.stroke();

    var small = Math.round(W * 0.026);
    setFont(g, small, false);
    g.fillStyle = PDF_SUB;
    y += Math.round(small * 2.1);
    var d = new Date();
    var meta = [
      paperName(b),
      pages.length + " ページ ・ 写真 " + n + " 点",
      d.getFullYear() + "/" + pad2(d.getMonth() + 1) + "/" + pad2(d.getDate())
    ];
    meta.forEach(function (t) { g.fillText(t, pad, y); y += Math.round(small * 1.8); });

    /* どのフォルダから持ってきたか。多いときは頭だけ */
    var names = Object.keys(who);
    if (names.length) {
      y += Math.round(small * 0.6);
      var head = names.slice(0, 4).join(" ／ ") + (names.length > 4 ? " ほか" + (names.length - 4) : "");
      wrapText(g, head, W - pad * 2).forEach(function (ln) {
        g.fillText(ln, pad, y); y += Math.round(small * 1.7);
      });
    }
    return p.cv;
  }

  /* 最後の1枚。真ん中にアイコンと FOLPO だけ。
     アイコンが読めなくても、文字だけで仕上げる */
  function endPage(b) {
    var p = blankPage(b), g = p.g, W = p.W, H = p.H;
    var side = Math.min(W, H);
    var ic = Math.round(side * 0.16);
    var big = Math.round(side * 0.06);
    var gap = Math.round(ic * 0.32);
    var top = Math.round((H - (ic + gap + big)) / 2);
    function word() {
      g.textAlign = "center";
      g.textBaseline = "alphabetic";
      g.fillStyle = "#3FAEB0";
      g.font = "700 " + big + "px 'Helvetica Neue', Arial, sans-serif";
      var x = W / 2, s = "FOLPO", sp = big * 0.18;
      var w = 0, i;
      for (i = 0; i < s.length; i++) w += g.measureText(s[i]).width;
      w += sp * (s.length - 1);
      g.textAlign = "left";
      var cx = x - w / 2, y = top + ic + gap + big * 0.85;
      for (i = 0; i < s.length; i++) {
        g.fillText(s[i], cx, y);
        cx += g.measureText(s[i]).width + sp;
      }
      return p.cv;
    }
    return new Promise(function (ok) {
      var im = new Image();
      var done = false;
      function fin(drawn) {
        if (done) return;
        done = true;
        if (drawn) {
          var x = Math.round((W - ic) / 2), r = Math.round(ic * 0.22);
          g.save();
          g.beginPath();
          g.moveTo(x + r, top);
          g.arcTo(x + ic, top, x + ic, top + ic, r);
          g.arcTo(x + ic, top + ic, x, top + ic, r);
          g.arcTo(x, top + ic, x, top, r);
          g.arcTo(x, top, x + ic, top, r);
          g.closePath();
          g.clip();
          g.drawImage(im, x, top, ic, ic);
          g.restore();
        }
        ok(word());
      }
      im.onload = function () { fin(true); };
      im.onerror = function () { fin(false); };
      setTimeout(function () { fin(false); }, 3000);
      im.src = "icon-512.png";
    });
  }

  /* 出どころの一覧。1枚ずつ、どのフォルダの・いつの・どんなメモか。
     入りきらなければ紙を足す */
  function creditPages(b, pages) {
    var rows = [];
    pages.forEach(function (pg, pn) {
      (pg.cards || []).forEach(function (c) {
        if (isText(c)) return;
        var it = anyItem(c.itemId);
        if (!it) return;
        var ex = exById(it.exId) || {};
        var t = new Date(it.createdAt || 0);
        var when = it.createdAt
          ? (t.getFullYear() + "/" + pad2(t.getMonth() + 1) + "/" + pad2(t.getDate())) : "";
        rows.push({
          pn: pn + 1,
          main: (ex.name || "（フォルダなし）"),
          sub: [ex.cat, ex.venue, when].filter(Boolean).join(" ・"),
          memo: (it.memo || "").split("\n")[0].slice(0, 60),
          tags: (it.tags || []).slice(0, 4).map(function (x) { return "#" + x; }).join(" ")
        });
      });
    });
    if (!rows.length) return [];

    var out = [], i = 0, no = 0;
    while (i < rows.length) {
      var p = blankPage(b), g = p.g, W = p.W, H = p.H;
      var pad = Math.round(W * 0.1);
      var head = Math.round(W * 0.032), small = Math.round(W * 0.021);
      g.textAlign = "left"; g.textBaseline = "alphabetic";
      var y = pad + head;
      setFont(g, head, true);
      g.fillStyle = PDF_INK;
      g.fillText("写真の出どころ" + (out.length ? "（つづき）" : ""), pad, y);
      y += Math.round(head * 1.4);
      g.strokeStyle = PDF_LINE;
      g.lineWidth = Math.max(1, Math.round(W * 0.0012));
      g.beginPath(); g.moveTo(pad, y); g.lineTo(W - pad, y); g.stroke();
      y += Math.round(small * 2);

      var bottom = H - pad;
      while (i < rows.length) {
        var r = rows[i];
        /* この1件に要る高さを先に測る。はみ出すなら次の紙へ */
        setFont(g, small, false);
        var memoLines = r.memo ? wrapText(g, r.memo, W - pad * 2 - Math.round(W * 0.07)) : [];
        var need = Math.round(small * 1.75) * (1 + memoLines.length + (r.tags ? 1 : 0))
          + Math.round(small * 0.9);
        if (y + need > bottom && i > no) break;

        var x2 = pad + Math.round(W * 0.07);
        setFont(g, small, true);
        g.fillStyle = PDF_SUB;
        g.fillText(pad2(i + 1), pad, y);
        g.fillStyle = PDF_INK;
        g.fillText(r.main, x2, y);
        setFont(g, small, false);
        g.fillStyle = PDF_SUB;
        var tail = (r.sub ? r.sub + " ・ " : "") + r.pn + " ページ目";
        g.fillText(tail, x2, y + Math.round(small * 1.6));
        y += Math.round(small * 1.6) * 2;
        if (memoLines.length) {
          g.fillStyle = PDF_INK;
          memoLines.forEach(function (ln) { g.fillText(ln, x2, y); y += Math.round(small * 1.6); });
        }
        if (r.tags) {
          g.fillStyle = PDF_SUB;
          g.fillText(r.tags, x2, y);
          y += Math.round(small * 1.6);
        }
        y += Math.round(small * 0.9);
        i++;
      }
      no = i;
      out.push(p.cv);
      if (out.length > 40) break;   /* まさかの無限増殖よけ */
    }
    return out;
  }

  function toJpeg(cv, q) {
    return new Promise(function (done, ng) {
      cv.toBlob(function (bl) { bl ? done(bl) : ng(new Error("画像を作れませんでした。")); },
        "image/jpeg", q || 0.92);
    });
  }

  /* ============================================================
     小さなPDF書き
     ------------------------------------------------------------
     1ページに写真を1枚、紙いっぱいに貼るだけ。
     JPEGはPDFがそのまま読める形なので、詰め直さずに入れている。
     外の部品は使わない。電波がなくても作れるように。
     ============================================================ */
  function pdfWrite(pages) {
    var chunks = [], len = 0, enc = new TextEncoder();
    function put(x) {
      var u = typeof x === "string" ? enc.encode(x) : x;
      chunks.push(u); len += u.length;
    }
    var at = [];
    function obj(n, body, stream) {
      at[n] = len;
      put(n + " 0 obj\n" + body + "\n");
      if (stream) { put("stream\n"); put(stream); put("\nendstream\n"); }
      put("endobj\n");
    }
    put("%PDF-1.4\n");
    /* ここは「このファイルは文字だけではない」という目印。生の値で置く */
    put(new Uint8Array([0x25, 0xE2, 0xE3, 0xCF, 0xD3, 0x0A]));

    var n = pages.length, kids = [];
    for (var i = 0; i < n; i++) kids.push((3 + i * 3) + " 0 R");
    obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
    obj(2, "<< /Type /Pages /Kids [" + kids.join(" ") + "] /Count " + n + " >>");
    pages.forEach(function (p, k) {
      var pg = 3 + k * 3, ct = pg + 1, im = pg + 2;
      obj(pg, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 " + p.w + " " + p.h + "]"
        + " /Resources << /XObject << /Im0 " + im + " 0 R >> >> /Contents " + ct + " 0 R >>");
      var sc = "q\n" + p.w + " 0 0 " + p.h + " 0 0 cm\n/Im0 Do\nQ";
      obj(ct, "<< /Length " + sc.length + " >>", sc);
      obj(im, "<< /Type /XObject /Subtype /Image /Width " + p.iw + " /Height " + p.ih
        + " /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length "
        + p.jpg.length + " >>", p.jpg);
    });

    var top = 2 + n * 3, xref = len;
    var t = "xref\n0 " + (top + 1) + "\n0000000000 65535 f \n";
    for (var k2 = 1; k2 <= top; k2++) {
      t += ("0000000000" + at[k2]).slice(-10) + " 00000 n \n";
    }
    put(t);
    put("trailer\n<< /Size " + (top + 1) + " /Root 1 0 R >>\nstartxref\n" + xref + "\n%%EOF\n");
    return new Blob(chunks, { type: "application/pdf" });
  }

  /* どのページを出すか選んでから作る。
     1ページだけでも、まとめてでも、出てくるものはPDFひとつ */
  function pdfSheet(b) {
    var ps = pagesOf(b);
    var live = [];
    ps.forEach(function (pg, n) { if ((pg.cards || []).length) live.push(n); });
    if (!live.length) { toast("まだ写真を貼っていません。", true); return; }

    sheet('<div class="panel-head"><h3>PDFにする</h3>'
      + '<button class="iconbtn" id="pfNo" aria-label="やめる"><svg><use href="#i-x"/></svg></button></div>'
      + '<div class="panel-body"><div class="stack">'
      /* 人に渡すときの体裁。どちらも覚えておく */
      + '<label class="rowbtn" for="pfCover" style="cursor:pointer"><div><b>表紙をつける</b>'
      + "<span>クリップボードの名前・紙の大きさ・枚数・日付を1枚目に</span></div>"
      + '<input type="checkbox" id="pfCover"' + (pdfOn("cover") ? " checked" : "") + "></label>"
      + '<label class="rowbtn" for="pfCred" style="cursor:pointer"><div><b>出どころの一覧をつける</b>'
      + "<span>どのフォルダの・いつの写真か、メモとタグを最後に並べます</span></div>"
      + '<input type="checkbox" id="pfCred"' + (pdfOn("credit") ? " checked" : "") + "></label>"
      + '<div class="label" style="margin-top:10px">どのページを出すか</div>'
      + (live.length > 1
          ? '<button class="rowbtn" data-pf="all"><div><b>ぜんぶ</b>'
            + "<span>" + live.length + " ページを1冊にまとめます</span></div>"
            + '<svg><use href="#i-book"/></svg></button>'
          : "")
      + live.map(function (n) {
          return '<button class="rowbtn" data-pf="' + n + '"><div><b>'
            + (live.length > 1 ? (n + 1) + " ページ目だけ" : "このページを出す") + "</b>"
            + "<span>" + ((ps[n].cards || []).length) + " 枚</span></div>"
            + '<svg><use href="#i-doc"/></svg></button>';
        }).join("")
      + '<div class="hintline">紙の大きさは ' + esc(paperName(b)) + " のまま出ます。"
      + "iPhoneなら、出てきたPDFの共有からそのまま印刷できます。</div>"
      + "</div></div>", "dialog");

    $("pfNo").onclick = closeSheet;
    $("pfCover").onchange = function () { setPdfOn("cover", this.checked); };
    $("pfCred").onchange = function () { setPdfOn("credit", this.checked); };
    Array.prototype.forEach.call($("panel").querySelectorAll("[data-pf]"), function (bt) {
      bt.onclick = function () {
        var v = bt.getAttribute("data-pf");
        /* 押した瞬間の入り切りで作る。閉じる前に控えておく */
        setPdfOn("cover", $("pfCover").checked);
        setPdfOn("credit", $("pfCred").checked);
        closeSheet();
        boardPdf(b, v === "all" ? null : [Number(v)]);
      };
    });
  }

  /* 選んだページを1冊のPDFにする。only を渡さなければ全部 */
  function boardPdf(b, only) {
    var all = pagesOf(b);
    var ps = all.filter(function (pg, n) {
      if (!(pg.cards || []).length) return false;
      return !only || only.indexOf(n) >= 0;
    });
    if (!ps.length) { toast("まだ写真を貼っていません。", true); return; }
    var sz = paperSize(b);
    /* PDFの寸法はポイント。1インチ72ポイント */
    var pw = Math.round(sz.w / 25.4 * 72), ph = Math.round(sz.h / 25.4 * 72);
    var wantCover = pdfOn("cover"), wantCred = pdfOn("credit");
    progress(4);

    /* 刷る紙を、順番どおりに並べておく。
       表紙と一覧は写真を使わないので、ここで先に作ってしまえる */
    var jobs = [];
    if (wantCover) jobs.push({ kind: "cover" });
    ps.forEach(function (pg) { jobs.push({ kind: "board", pg: pg }); });
    var creds = [];
    if (wantCred) {
      try { creds = creditPages(b, ps); } catch (e) { creds = []; }
      creds.forEach(function (cv) { jobs.push({ kind: "ready", cv: cv }); });
    }
    jobs.push({ kind: "end" });
    var extra = (wantCover ? 1 : 0) + creds.length + 1;
    toast("1冊にまとめています…（" + ps.length + "ページ"
      + (extra ? " ＋ " + extra + "ページ" : "") + "）");

    var out = [], i = 0;
    function add(cv) {
      return toJpeg(cv, 0.9).then(function (bl) { return bl.arrayBuffer(); })
        .then(function (ab) {
          out.push({ w: pw, h: ph, iw: cv.width, ih: cv.height, jpg: new Uint8Array(ab) });
        });
    }
    (function next() {
      if (i >= jobs.length) {
        progress(94);
        try {
          var blob = pdfWrite(out);
          /* 名前だけにする。ページが2枚以上あって1枚だけ出すときは、何ページ目かを添える */
          var many = all.filter(function (pg) { return (pg.cards || []).length; }).length > 1;
          var nm = safeName(b.name)
            + (only && many ? "_" + (only[0] + 1) + "ページ" : "") + ".pdf";
          handOver(blob, nm).then(function (how) {
            progress(100);
            if (how !== "cancel") toast("1冊にしました（" + out.length + "ページ・" + mb(blob.size) + "）");
          }).catch(function (e) { progress(100); toast(why(e), true); });
        } catch (e) { progress(100); toast(why(e), true); }
        return;
      }
      var job = jobs[i++];
      progress(4 + Math.round((i / jobs.length) * 86));
      var make = job.kind === "board" ? renderPage(b, job.pg)
        : job.kind === "end" ? endPage(b)
        : Promise.resolve(job.kind === "cover" ? coverPage(b, ps) : job.cv);
      make.then(add).then(next)
        .catch(function (e) { progress(100); toast(why(e), true); });
    })();
  }

  /* 貼る写真を選ぶ。フォルダを跨いで全部から選べる */
  /* ボードの＋。棚の＋と同じように、何を足すかを先に選ぶ */
  function boardAddMenu() {
    var b = boardById(curBoard);
    if (!b) return;
    sheet('<div class="panel-head"><h3>紙に足す</h3>'
      + '<button class="iconbtn" id="baNo" aria-label="閉じる"><svg><use href="#i-x"/></svg></button></div>'
      + '<div class="panel-body"><div class="stack">'
      + '<button class="rowbtn" id="baPic"><div><b>写真を貼る</b>'
      + "<span>フォルダを跨いで、全部の中から選べます</span></div>"
      + '<svg><use href="#i-cam"/></svg></button>'
      + '<label class="rowbtn" id="baRoll" for="boardFileIn" style="cursor:pointer"><div><b>カメラロールから貼る</b>'
      + "<span>入れた写真は「クリップボードの写真」フォルダにも残ります</span></div>"
      + '<svg><use href="#i-cam"/></svg></label>'
      + '<button class="rowbtn" id="baTx"><div><b>文字を入れる</b>'
      + "<span>見出し、ひとこと、日付など。大きさ・色・書体を選べます</span></div>"
      + '<svg><use href="#i-note"/></svg></button>'
      + "</div></div>", "dialog");
    $("baNo").onclick = closeSheet;
    $("baPic").onclick = function () { closeSheet(); boardPick(); };
    $("baTx").onclick = function () { closeSheet(); addText(b); };
    /* 選ぶ画面は label で開く（iPhone・Mac で確実に開くように）。閉じるのは選んだあと */
    $("baRoll").onclick = function () { fileWait(); };
  }

  /* カメラロールから直接貼る。写真は「ボードの写真」フォルダに入れておく。
     フォルダに置かないと、同期にも、出どころの一覧にも乗らないので */
  function boardFolder() {
    var ex = null;
    exs.forEach(function (x) { if (x.forBoard) ex = x; });
    if (ex) return Promise.resolve(ex);
    ex = { id: uid(), name: dedupeName("クリップボードの写真"), cat: "", date: today(),
           venue: "", note: "", forBoard: true, createdAt: Date.now() };
    return DB.put("exhibitions", ex).then(function () { exs.push(ex); return ex; });
  }
  $("boardFileIn").onchange = function () {
    var list = Array.prototype.slice.call(this.files || []);
    this.value = "";
    closeSheet();
    var b = boardById(curBoard);
    if (!b || !list.length) return;
    var ids = [], failed = 0;
    progress(2);
    toast(list.length + " 枚を取り込んでいます…");
    boardFolder().then(function (ex) {
      var chain = Promise.resolve();
      list.forEach(function (f, n) {
        chain = chain.then(function () {
          return savePhoto(f, ex.id, [], n).then(function (rec) { ids.push(rec.id); },
            function () { failed++; })
            .then(function () { progress(Math.round(((ids.length + failed) / list.length) * 100)); });
        });
      });
      return chain;
    }).then(function () {
      progress(100);
      if (!ids.length) { toast("取り込めませんでした", true); return; }
      pasteCards(b, ids);
      saveBoard(b, function () {
        paint();
        toast(ids.length + " 枚を貼りました" + (failed ? "（" + failed + " 枚は入りませんでした）" : ""), !!failed);
      });
    }).catch(function (e) { progress(100); toast(why(e), true); });
  };

  /* まん中あたりから、少しずつずらして重ねて置く。
     入れ先は、いま画面に見えているページ */
  function pasteCards(b, ids) {
    var page = shownPage(b);
    var k = (page.cards || []).length;
    ids.forEach(function (id, i) {
      var step = (k + i) % 8;
      page.cards.push({
        id: uid(), itemId: id,
        x: 0.34 + (step % 4) * 0.1, y: 0.3 + Math.floor(step / 4) * 0.22,
        w: 0.34, rot: 0
      });
    });
  }

  function boardPick() {
    var b = boardById(curBoard);
    if (!b) return;
    var all = (browseAll || []).filter(function (it) { return it.kind === "photo" && (it.thumbId || it.blobId); });
    /* 貼るときは、いつも新しい順。フォルダの並べ方には合わせない */
    all.sort(function (x, y) { return (y.createdAt || 0) - (x.createdAt || 0); });
    if (!all.length) { toast("貼れる写真がまだありません。", true); return; }
    var take = {};

    ensureUrls(all.slice(0, 200).map(function (it) { return it.thumbId || it.blobId; })).then(function () {
      sheet('<div class="panel-head"><h3>貼る写真を選ぶ</h3>'
        + '<div style="display:flex;gap:8px">'
        + '<button class="iconbtn" id="bpNo" aria-label="やめる"><svg><use href="#i-x"/></svg></button>'
        + '<button class="iconbtn ok" id="bpOk" aria-label="貼る"><svg><use href="#i-check"/></svg></button>'
        + "</div></div>"
        + '<div class="panel-body">'
        + '<div class="seekfield"><svg><use href="#i-search"/></svg>'
        + '<input id="bpQ" type="search" placeholder="フォルダ名・タグ・メモで絞る" autocomplete="off"></div>'
        + '<div class="hintline" id="bpN">まだ選んでいません</div>'
        + '<div class="pickgrid" id="bpGrid"></div></div>', "dialog");
      noAutofill($("panel"));

      function count() {
        var k = Object.keys(take).length;
        $("bpN").textContent = k ? (k + " 枚を選んでいます") : "まだ選んでいません";
      }
      /* 探すのは、フォルダの名前・カテゴリ・タグ・メモ。
         どれかに当たれば残す */
      function hay(it) {
        var ex = exById(it.exId) || {};
        return ((ex.name || "") + " " + (ex.cat || "") + " " + (ex.venue || "")
          + " " + (it.memo || "") + " " + (it.tags || []).join(" ") + " " + fieldText(it)).toLowerCase();
      }
      function fill() {
        var q = normQ($("bpQ") ? $("bpQ").value : "");
        var rows = q ? all.filter(function (it) { return hay(it).indexOf(q) >= 0; }) : all;
        rows = rows.slice(0, 200);
        var g = $("bpGrid");
        if (!g) return;
        if (!rows.length) { g.innerHTML = '<div class="bnone">見つかりませんでした</div>'; return; }
        g.innerHTML = rows.map(function (it) {
          var src = urlCache[it.thumbId || it.blobId];
          var ex = exById(it.exId);
          return '<button class="pickcell" data-pk2="' + esc(it.id) + '" aria-pressed="'
            + (!!take[it.id]) + '">'
            + (src ? '<img src="' + src + '" alt="" loading="lazy">' : "")
            + '<span class="pkex">' + esc((ex && ex.name) || "") + "</span></button>";
        }).join("");
        Array.prototype.forEach.call(g.querySelectorAll("[data-pk2]"), function (bt) {
          bt.onclick = function () {
            var id = bt.getAttribute("data-pk2");
            if (take[id]) delete take[id]; else take[id] = 1;
            bt.setAttribute("aria-pressed", String(!!take[id]));
            count();
          };
        });
      }
      /* 絞ったときに、まだ読み込んでいない写真が出てくることがある */
      $("bpQ").oninput = function () {
        var q = normQ(this.value);
        var rows = (q ? all.filter(function (it) { return hay(it).indexOf(q) >= 0; }) : all).slice(0, 200);
        ensureUrls(rows.map(function (it) { return it.thumbId || it.blobId; })).then(fill);
      };
      fill();
      $("bpNo").onclick = function () { closeSheet(); };
      $("bpOk").onclick = function () {
        var ids = Object.keys(take);
        if (!ids.length) { closeSheet(); return; }
        pasteCards(b, ids);
        saveBoard(b, function () { closeSheet(); paint(); toast(ids.length + " 枚を貼りました"); });
      };
    });
  }

  /* ============================================================
     左右スワイプ
     ============================================================ */
  function attachSwipe(el, onPrev, onNext) {
    var x0 = null, y0 = null;
    el.addEventListener("touchstart", function (e) {
      if (e.touches.length !== 1) { x0 = null; return; }
      x0 = e.touches[0].clientX; y0 = e.touches[0].clientY;
    }, { passive: true });
    el.addEventListener("touchend", function (e) {
      if (x0 == null) return;
      var t = e.changedTouches[0];
      var dx = t.clientX - x0, dy = t.clientY - y0;
      x0 = null;
      if (Math.abs(dx) < 50 || Math.abs(dx) < Math.abs(dy) * 1.4) return;
      if (dx < 0) onNext(); else onPrev();
    }, { passive: true });
  }

  /* ============================================================
     1件ずつ大きく見る（インデックス表示）
     ============================================================ */
  /* 下の点。数が多いときは「3 / 24」に切り替える */
  var DOTMAX = 12;

  /* 1件ぶんの見出し・メモ・タグ */
  function slideInfo(it) {
    if (!it) return "";
    var t = new Date(it.createdAt || 0);
    return '<div class="slidehead"><span class="when">'
      + t.getFullYear() + "/" + pad2(t.getMonth() + 1) + "/" + pad2(t.getDate())
      + " " + pad2(t.getHours()) + ":" + pad2(t.getMinutes()) + "</span>"
      + '<div class="slideact">'
      + '<button class="star" data-fav="' + esc(it.id) + '" aria-pressed="' + (!!it.fav) + '" aria-label="お気に入り">★</button>'
      + '<button class="ghost" data-open="' + esc(it.id) + '">編集</button>'
      + "</div></div>"
      + (it.memo ? "<p>" + esc(it.memo) + "</p>" : '<p class="empty">メモなし</p>')
      + ((it.tags && it.tags.length)
          ? '<div class="chipset">' + it.tags.map(function (x) {
              return '<span class="chip"><button class="tap" data-find="' + esc(x) + '">#' + esc(x) + "</button></span>";
            }).join("") + "</div>"
          : "");
  }

  function wireDots(list) {
    var track = $("feedTrack"), dots = $("feedDots"), info = $("feedInfo");
    var total = list.length;
    if (!track || !dots || !total) return;

    function draw(i) {
      if (total <= 1) dots.innerHTML = "";
      else if (total > DOTMAX) {
        dots.className = "dots count";
        dots.innerHTML = "<span>" + (i + 1) + " / " + total + "</span>";
      } else {
        dots.className = "dots";
        var h = "";
        for (var k = 0; k < total; k++) h += '<i' + (k === i ? ' class="on"' : "") + "></i>";
        dots.innerHTML = h;
      }
      if (info) { info.innerHTML = slideInfo(list[i]); wireSlideBtns(); }
    }

    var at = -1;
    function sync() {
      var w = track.clientWidth || 1;
      var i = Math.round(track.scrollLeft / w);
      if (i < 0) i = 0;
      if (i > total - 1) i = total - 1;
      if (i !== at) { at = i; draw(i); }
    }
    track.addEventListener("scroll", function () {
      if (track._t) return;
      track._t = setTimeout(function () { track._t = null; sync(); }, 60);
    }, { passive: true });
    draw(0); at = 0;
  }

  /* 1件ずつ大きく。横にスワイプして送る */
  function feedHtml(list) {
    var out = ['<div class="feedwrap"><div class="feedtrack" id="feedTrack">'];
    list.forEach(function (it) {
      var src = urlCache[it.blobId] || "";
      var media;
      if (it.kind === "photo") {
        media = '<img src="' + src + '" loading="lazy" decoding="async" alt="">';
      } else if (it.kind === "video") {
        media = '<video src="' + src + '" controls playsinline preload="metadata"></video>';
      } else if (it.kind === "text") {
        media = '<div class="tt">' + (it.memo ? esc(it.memo) : '<span class="ttempty">（空のメモ）</span>') + "</div>";
      } else if (it.kind === "file") {
        media = fileTile(it, true);
      } else {
        media = '<div class="wave2">';
        for (var k = 0; k < 24; k++) {
          var h = 16 + ((it.id.charCodeAt(k % it.id.length) * 7) % 78);
          media += '<i style="height:' + h + '%"></i>';
        }
        media += '</div><audio src="' + src + '" controls preload="metadata"></audio>';
      }
      var cls = it.kind === "text" ? " textonly"
              : it.kind === "file" ? " fileonly"
              : (it.kind === "audio" ? " audioonly" : "");
      out.push('<div class="fslide"><div class="slidemedia' + cls + '">' + media + "</div></div>");
    });
    out.push("</div>");
    out.push('<div class="dots" id="feedDots"></div>');
    out.push('<div class="slidebody" id="feedInfo"></div>');
    out.push("</div>");
    return out.join("");
  }

  /* 見出しの中のボタン。送るたびに付け直す */
  function wireSlideBtns() {
    var box = $("feedInfo");
    if (!box) return;
    Array.prototype.forEach.call(box.querySelectorAll("[data-find]"), function (b) {
      b.onclick = function (ev) { ev.stopPropagation(); searchByTag(b.getAttribute("data-find")); };
    });
    Array.prototype.forEach.call(box.querySelectorAll("[data-fav]"), function (b) {
      b.onclick = function (ev) {
        ev.stopPropagation();
        var it = itemById(b.getAttribute("data-fav"));
        if (!it) return;
        it.fav = !it.fav;
        b.setAttribute("aria-pressed", String(it.fav));
        DB.put("items", it).catch(function (e) { toast(why(e), true); });
      };
    });
  }

  function wireFeed(list) { wireDots(list); }

  /* ============================================================
     見た目の設定
     ============================================================ */
  function lookDialog() {
    var GROUPS = [
      { key: "theme",   name: "明るさ",       opts: [["auto", "端末に合わせる"], ["light", "明るい"], ["dark", "暗い"]] },
      { key: "face",    name: "書体",         opts: [["gothic", "Helvetica"], ["din", "DIN風"], ["mincho", "明朝見出し"]] },
      { key: "density", name: "余白",         opts: [["tight", "詰める"], ["normal", "標準"], ["airy", "ゆったり"]] },
      { key: "radius",  name: "角の丸み",     opts: [["sharp", "角ばる"], ["normal", "標準"], ["soft", "丸い"]] },
      { key: "cols",    name: "一覧の列数",   opts: [["2", "2列"], ["3", "3列"], ["4", "4列"]] }
    ];

    var body = '<div class="field"><div class="label">配色</div>'
      + '<div class="swatches">'
      + PALETTES.map(function (x) {
          return '<button class="sw" data-set="palette" data-val="' + x.k + '" title="' + esc(x.name) + '"'
            + ' aria-label="' + esc(x.name) + '" aria-pressed="' + (lookOf("palette") === x.k) + '">'
            + '<i style="background:' + x.bg + '">'
            + '<b style="background:' + x.dot + '"></b></i></button>';
        }).join("")
      + '</div><div class="saveflag" id="lkPalName"></div></div>';

    GROUPS.forEach(function (g) {
      body += '<div class="field"><div class="label">' + esc(g.name) + "</div>"
        + '<div class="segs">'
        + g.opts.map(function (o) {
            return '<button data-set="' + g.key + '" data-val="' + o[0] + '" aria-pressed="'
              + (lookOf(g.key) === o[0]) + '">' + esc(o[1]) + "</button>";
          }).join("")
        + "</div></div>";
    });

    var AREAS = [
      { k: "banner", name: "上のバナー", note: "いちばん上の帯。横長がきれいに出ます" },
      { k: "bg1",    name: "上のエリア", note: "見出し・タブ・検索窓のうしろ" },
      { k: "bg2",    name: "中のエリア", note: "フォルダや写真が並ぶところ" },
      { k: "bg3",    name: "メニューのエリア", note: "ホーム・タグ・設定が並ぶところ" }
    ];
    var skinBody = '<div class="field"><div class="label">バナーと背景</div>'
      + '<div class="skins">' + AREAS.map(function (a) {
        var has = !!SKIN[a.k], col = recall(a.k + "col") || "";
        return '<div class="skinrow"><div class="skinname">' + esc(a.name)
          + "<span>" + esc(a.note) + "</span></div>"
          + '<div class="skinbtns">'
          + ('<button class="ghost colbtn" data-col="' + a.k + '"'
              + (col ? ' style="border-color:' + esc(col) + ';background:' + esc(col) + '"' : "") + ">色</button>")
          + '<button class="ghost" data-pick="' + a.k + '">画像</button>'
          + ((has || col) ? '<button class="ghost" data-clear="' + a.k + '">戻す</button>' : "")
          + "</div></div>";
      }).join("") + "</div>"
      + '<div class="hintline">画像を選ぶと、位置と大きさを決める画面になります。'
      + "決めたぶんだけを切り取って、この端末の中に持ちます。</div></div>";

    sheet('<div class="panel-head"><h3>見た目を整える</h3>'
      + '<button class="iconbtn ok" id="lkClose" aria-label="完了"><svg><use href="#i-check"/></svg></button></div>'
      + '<div class="panel-body">'
      + '<div class="preview">'
      + '<div class="pvname">2026AW 合同展示会</div>'
      + '<div class="pvmeta">2026-09-18 · 表参道 GYRE 4F · 12点</div>'
      + '<div class="pvgrid"><i></i><i></i><i></i><i></i></div>'
      + '<div class="pvbody">ここが本文の見え方です。余白と行の高さが変わります。</div>'
      + "</div>"
      + skinBody
      + body
      /* どちらの端末の見た目を使うかは、本人にしか決められない。
         ふだんは「あとで変えたほう」に揃えているが、
         二台でちがう見た目のまま出会ったときは、それでは決まらない */
      + '<button class="rowbtn" id="lkPush" style="margin-top:4px"><div>'
      + "<b>この見た目を、ほかの端末にも送る</b>"
      + "<span>いまこの端末で見えている配色・背景・広告の設定を、"
      + "ほかの端末にも写します。食い違っているときはこれで揃います</span></div>"
      + '<svg><use href="#i-up"/></svg></button>'
      + '</div>'
      + '<div class="panel-foot"><span></span><button class="ghost" id="lkReset">はじめの設定に戻す</button></div>', "dialog");

    $("lkClose").onclick = closeSheet;

    $("lkPush").onclick = function () {
      savePrefs(true).then(function () {
        closeSheet();
        if (!Shelf.linked()) { toast("先に" + meWhere() + "からログインしてください。", true); return; }
        toast("この見た目を送ります…");
        syncNow(null, false, "up");
      });
    };

    Array.prototype.forEach.call(document.querySelectorAll("[data-pick]"), function (b) {
      b.onclick = function () { closeSheet(); pickSkin(b.getAttribute("data-pick")); };
    });
    Array.prototype.forEach.call(document.querySelectorAll("[data-clear]"), function (b) {
      b.onclick = function () { closeSheet(); clearSkin(b.getAttribute("data-clear")); };
    });
    Array.prototype.forEach.call(document.querySelectorAll("[data-col]"), function (b) {
      b.onclick = function () { colorDialog(b.getAttribute("data-col")); };
    });

    function palName() {
      var cur = lookOf("palette");
      for (var i = 0; i < PALETTES.length; i++) {
        if (PALETTES[i].k === cur) $("lkPalName").textContent = PALETTES[i].name;
      }
    }
    palName();

    Array.prototype.forEach.call(document.querySelectorAll("[data-set]"), function (b) {
      b.onclick = function () {
        var key = b.getAttribute("data-set");
        remember(key, b.getAttribute("data-val"));
        Array.prototype.forEach.call(document.querySelectorAll('[data-set="' + key + '"]'), function (x) {
          x.setAttribute("aria-pressed", String(x === b));
        });
        applyLook(); palName(); paintStage(); savePrefs();
      };
    });

    $("lkReset").onclick = function () {
      LOOK.forEach(function (o) { try { localStorage.removeItem("expo." + o.key); } catch (e) {} });
      applyLook(); paintStage(); savePrefs(); closeSheet();
      toast("はじめの設定に戻しました");
    };
  }

  /* ============================================================
     アプリ内カメラ
     写真アプリ（カメラロール）には保存されず、このアプリの中だけに入る
     ============================================================ */
  /* ============================================================
     アプリ内カメラ（v128 で作り直し）
     ------------------------------------------------------------
     ・1枚撮るたびに、すぐ保存する。途中で閉じても、電池が切れても、
       撮ったぶんは残る（前は「終わる」まで手もとに抱えていた）
     ・自動仕分け（v129）：入れるフォルダを一度選べば、替えるまでずっと
       そこに入れる。棚（ホーム）から開いても同じフォルダに入る。
       何も選んでいないときだけ「受け箱」に入れる
     ・上の札で、入れるフォルダとブランド（タグ）をその場で替えられる。
       フォルダもブランドと同じく、押すだけで替わる札にした（v129）
     ・左下の小さい絵を押すと、いま撮った1枚に価格などを書ける
     ============================================================ */

  /* 受け箱。入れるフォルダを決めずに撮ったものが入る。
     最初に1枚保存するときに作る（開いて閉じただけで空のフォルダが増えないように） */
  function inboxFolder() {
    var ex = null;
    exs.forEach(function (x) { if (x.inbox) ex = x; });
    if (ex) return Promise.resolve(ex);
    ex = { id: uid(), name: dedupeName("受け箱"), cat: "", date: today(),
           venue: "", note: "", inbox: true, createdAt: Date.now() };
    return DB.put("exhibitions", ex).then(function () { exs.push(ex); return ex; });
  }
  function inboxId() {
    for (var i = 0; i < exs.length; i++) if (exs[i].inbox) return exs[i].id;
    return "";
  }
  /* どこに入れるか。フォルダの中から開いたらそのフォルダ。
     棚から開いたら、前に選んだフォルダ（替えるまでずっと）。前は12時間で切れていた */
  function camTarget() {
    if (screen === "folder" && curEx && exById(curEx) && !exById(curEx).forBoard) return curEx;
    return savedTarget() || inboxId();
  }
  function savedTarget() {
    var last = recall("camEx"), ex = exById(last);
    return ex && !ex.forBoard ? last : "";
  }
  /* 入れ先に選んだ。次から棚で開いてもここに入る。札の並びも前に寄せる */
  function setTarget(id) {
    remember("camEx", id || "");
    if (!id) return;
    var r = camRecent().filter(function (x) { return x !== id; });
    r.unshift(id);
    remember("camRecent", JSON.stringify(r.slice(0, 20)));
  }
  function camRecent() {
    try { var r = JSON.parse(recall("camRecent") || "[]"); return Array.isArray(r) ? r : []; } catch (e) { return []; }
  }
  /* フォルダの札に並べる順。最近入れた先 → 日付の新しいフォルダ。受け箱は札の最後 */
  function folderChips(cur) {
    var seen = {}, out = [];
    function add(id) {
      var ex = exById(id);
      if (!ex || ex.forBoard || ex.inbox || seen[id]) return;
      seen[id] = 1; out.push(ex);
    }
    add(cur);
    camRecent().forEach(add);
    exs.forEach(function (x) { add(x.id); });
    return out.slice(0, 8);
  }
  /* ブランドの候補。そのフォルダで使ったタグを先に、新しい順で */
  function recentTags(exId) {
    var pool = (browseAll || []).concat(screen === "folder" ? items : []);
    pool = pool.slice().sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
    var seen = {}, mine = [], rest = [];
    pool.forEach(function (it) {
      (it.tags || []).forEach(function (t) {
        if (seen[t]) return;
        seen[t] = 1;
        (exId && it.exId === exId ? mine : rest).push(t);
      });
    });
    return mine.concat(rest).slice(0, 10);
  }
  /* 入れる先のフォルダを選ぶ一覧。カメラの中と、選んで移すときで共用 */
  function folderRows(curId, skipId) {
    var ib = null, rest = [];
    exs.forEach(function (x) {
      if (x.forBoard || x.id === skipId) return;
      if (x.inbox) ib = x; else rest.push(x);
    });
    var rows = [];
    if (skipId !== undefined ? ib : true) {
      rows.push('<button class="exrow" data-goex="' + (ib ? ib.id : "") + '" aria-pressed="' + ((ib ? ib.id : "") === (curId || "")) + '">'
        + "<b>" + esc(ib ? ib.name : "受け箱") + "</b><span>あとで振り分ける</span></button>");
    }
    rest.forEach(function (x) {
      rows.push('<button class="exrow" data-goex="' + x.id + '" aria-pressed="' + (x.id === curId) + '">'
        + "<b>" + esc(x.name) + "</b><span>" + esc(x.date || "") + "</span></button>");
    });
    return '<div class="exrows">' + rows.join("") + "</div>"
      + '<div class="exnew"><input class="inp" id="exNewName" placeholder="新しいフォルダの名前" autocomplete="off">'
      + '<button class="cta" id="exNewGo">作る</button></div>';
  }
  /* 名前だけで、すぐフォルダを作る。撮っている最中に、作る画面を開かせない */
  function quickFolder(name) {
    name = String(name || "").trim();
    if (!name) return Promise.reject(new Error("名前を入れてください。"));
    if (nameTaken(name, null)) return Promise.reject(new Error("「" + name + "」はもうあります。別の名前にしてください。"));
    var rec = { id: uid(), name: name, date: today(), venue: "", note: "", cat: "",
                tpl: "", form: "", createdAt: Date.now() };
    return DB.put("exhibitions", rec).then(function () {
      exs.unshift(rec);
      exs.sort(function (a, b) { return String(b.date || "").localeCompare(String(a.date || "")); });
      return rec;
    });
  }
  function wireFolderRows(root, pick) {
    Array.prototype.forEach.call(root.querySelectorAll("[data-goex]"), function (b) {
      b.onclick = function () { pick(b.getAttribute("data-goex")); };
    });
    var go = root.querySelector("#exNewGo"), inp = root.querySelector("#exNewName");
    function make() {
      quickFolder(inp.value).then(function (rec) { pick(rec.id); }, function (e) { toast(why(e), true); inp.focus(); });
    }
    if (go) go.onclick = make;
    if (inp) inp.onkeydown = function (e) { if (e.key === "Enter") { e.preventDefault(); make(); } };
  }

  function camera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      toast("この端末ではアプリ内カメラが使えません。「取り込む」から選んでください。", true);
      return;
    }

    var box = $("cam"), stream = null, facing = "environment";
    var busy = false, closed = false;
    var exAt = camTarget();
    var brand = (screen === "folder" && curTag !== "all" && curTag !== "none") ? curTag
      : (exAt && exAt === recall("camEx") ? (recall("camBrand") || "") : "");
    /* 撮った数・保存し終えた数。last は最後の1枚 { url, rec, wait } */
    var count = 0, saved = 0, failed = 0, last = null;
    var chain = Promise.resolve();
    var layerFlush = null;

    box.className = "cam on";
    document.body.style.overflow = "hidden";
    box.innerHTML = '<div style="margin:auto;color:#fff;font-size:13px;text-align:center;padding:24px">'
      + "カメラの使用を許可してください…<br><br>"
      + '<button class="ghost" id="camCancel" style="color:#fff;border-color:#666">やめる</button></div>';
    $("camCancel").onclick = function () { shutdown(); };

    open();

    function open() {
      if (stream) stream.getTracks().forEach(function (t) { t.stop(); });
      navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: facing }, width: { ideal: 2560 }, height: { ideal: 1440 } },
        audio: false
      }).then(function (st) {
        if (closed) { st.getTracks().forEach(function (t) { t.stop(); }); return; }
        stream = st; paintCam();
      }).catch(function (e) {
        shutdown();
        var n = e && e.name;
        if (n === "NotAllowedError") toast("カメラの使用が許可されませんでした。設定から許可してください。", true);
        else if (n === "NotFoundError") toast("カメラが見つかりませんでした。", true);
        else toast("カメラを使えませんでした。" + (n ? "（" + n + "）" : ""), true);
      });
    }

    function whereName() {
      var ex = exById(exAt);
      return ex ? ex.name : "受け箱";
    }
    /* 前に選んだ入れ先がまだ無いなら（初めて・消した）、何も選んでいない扱い */
    if (exAt && !exById(exAt)) exAt = "";

    function paintCam() {
      box.innerHTML = '<video id="camV" playsinline autoplay muted></video>'
        + '<div class="camflash" id="camF"></div>'
        + '<div class="cam-top">'
        + '<button id="camX" aria-label="閉じる"><svg><use href="#i-x"/></svg></button>'
        + '<span class="camspace"></span>'
        + '<button id="camFlip" aria-label="前面と背面の切り替え"><svg><use href="#i-flip"/></svg></button>'
        + "</div>"
        + '<div class="cambrands camfolders" id="camFo"></div>'
        + '<div class="cambrands" id="camB"></div>'
        + '<div class="cam-bot">'
        + '<button class="tray" id="camTray" aria-label="いま撮った1枚に書く"></button>'
        + '<button class="shutter" id="camS" aria-label="撮る"></button>'
        + '<button class="camdone" id="camD">終わる</button>'
        + "</div>"
        + '<div class="camlayer" id="camL"></div>';

      var v = $("camV");
      v.srcObject = stream;
      v.play().catch(function () {});

      $("camX").onclick = function () { leave(false); };
      $("camD").onclick = function () { leave(true); };
      $("camFlip").onclick = function () {
        facing = facing === "environment" ? "user" : "environment";
        open();
      };
      $("camS").onclick = shoot;
      $("camTray").onclick = fieldsLayer;
      paintWhere(); paintBrands(); paintTray();
    }

    /* フォルダの札。ブランドの札と同じ形で、押せばそこが入れ先になる */
    function paintWhere() {
      var row = $("camFo");
      if (!row) return;
      var ib = inboxId(), list = folderChips(exAt);
      var onInbox = !exAt || exAt === ib;
      row.innerHTML = '<span class="cbl">フォルダ</span>'
        + list.map(function (x) {
            return '<button data-cf="' + x.id + '" aria-pressed="' + (x.id === exAt) + '">' + esc(x.name) + "</button>";
          }).join("")
        + '<button data-cf="' + ib + '" aria-pressed="' + onInbox + '">受け箱</button>'
        + '<button class="cbadd" id="camFAdd" aria-label="フォルダを選ぶ・作る">＋</button>';
      Array.prototype.forEach.call(row.querySelectorAll("[data-cf]"), function (b) {
        b.onclick = function () { pickWhere(b.getAttribute("data-cf")); };
      });
      $("camFAdd").onclick = whereLayer;
    }
    function pickWhere(id) {
      if (id !== exAt) {
        exAt = id;
        /* フォルダを替えたら、ブランドは外す。前のブランドのまま撮り続けないように */
        setBrand("");
      }
      setTarget(exAt);
      paintWhere(); paintBrands();
    }

    function paintBrands() {
      var row = $("camB");
      if (!row) return;
      var list = recentTags(exAt);
      if (brand && list.indexOf(brand) < 0) list.unshift(brand);
      row.innerHTML = '<span class="cbl">ブランド</span>'
        + '<button data-cb="" aria-pressed="' + (!brand) + '">なし</button>'
        + list.map(function (t) {
            return '<button data-cb="' + esc(t) + '" aria-pressed="' + (t === brand) + '">' + esc(t) + "</button>";
          }).join("")
        + '<button class="cbadd" id="camBAdd" aria-label="ブランドを足す">＋</button>';
      Array.prototype.forEach.call(row.querySelectorAll("[data-cb]"), function (b) {
        b.onclick = function () { setBrand(b.getAttribute("data-cb")); };
      });
      $("camBAdd").onclick = brandLayer;
    }
    function setBrand(t) {
      brand = t || "";
      remember("camBrand", brand);
      paintBrands();
    }

    function paintTray() {
      var tray = $("camTray");
      if (!tray) return;
      var wait = count > saved + failed;
      tray.className = "tray" + (wait ? " saving" : "");
      if (!last) { tray.innerHTML = '<span style="opacity:.7">0</span>'; return; }
      tray.innerHTML = '<img src="' + last.url + '" alt=""><b>' + saved + "</b>";
    }

    /* カメラの上に重ねる小窓。下に寄せて、写真の大半は見えたままにする */
    function layer(html) {
      var L = $("camL");
      if (!L) return null;
      L.innerHTML = '<div class="campanel">' + html + "</div>";
      L.className = "camlayer on";
      L.onclick = function (e) { if (e.target === L) unlayer(); };
      Array.prototype.forEach.call(L.querySelectorAll("[data-lx]"), function (b) { b.onclick = unlayer; });
      return L;
    }
    function unlayer() {
      if (layerFlush) { var f = layerFlush; layerFlush = null; f(); }
      var L = $("camL");
      if (L) { L.className = "camlayer"; L.innerHTML = ""; }
    }

    function whereLayer() {
      var L = layer('<div class="camhead"><b>入れるフォルダ</b>'
        + '<button data-lx aria-label="閉じる"><svg><use href="#i-x"/></svg></button></div>'
        + '<div class="cambody">' + folderRows(exAt) + "</div>");
      if (!L) return;
      wireFolderRows(L, function (id) { unlayer(); pickWhere(id); });
    }

    function brandLayer() {
      var L = layer('<div class="camhead"><b>ブランドを足す</b>'
        + '<button data-lx aria-label="閉じる"><svg><use href="#i-x"/></svg></button></div>'
        + '<div class="cambody"><div class="exnew"><input class="inp" id="camBName" placeholder="ブランドの名前" autocomplete="off">'
        + '<button class="cta" id="camBGo">決定</button></div></div>');
      if (!L) return;
      var inp = $("camBName");
      function go() {
        var v = inp.value.trim().replace(/^[#＃]+/, "");
        if (!v) { inp.focus(); return; }
        unlayer(); setBrand(v);
      }
      $("camBGo").onclick = go;
      inp.onkeydown = function (e) { if (e.key === "Enter") { e.preventDefault(); go(); } };
      setTimeout(function () { inp.focus(); }, 50);
    }

    /* いま撮った1枚に書く。保存し終わるのを待ってから開く */
    function fieldsLayer() {
      if (!last) return;
      var shot = last;
      shot.wait.then(function (rec) {
        if (!rec || closed) return;
        var L = layer('<div class="camhead"><img src="' + shot.url + '" alt=""><b>この1枚に書く</b>'
          + '<button class="ok" data-lx aria-label="完了"><svg><use href="#i-check"/></svg></button></div>'
          + '<div class="cambody">' + fieldsHtml(rec)
          + '<div class="labelrow"><label class="label" for="camMemo">メモ</label>' + voiceBtn("camVoice") + "</div>"
          + '<textarea class="ta" id="camMemo">' + esc(rec.memo || "") + "</textarea></div>");
        if (!L) return;
        function put(p) {
          Object.keys(p).forEach(function (k) { rec[k] = p[k]; });
          DB.put("items", rec).catch(function (e) { toast(why(e), true); });
        }
        var fw = wireFields(L, rec, put);
        var memo = $("camMemo"), mt = null, mv = null;
        memo.oninput = function () {
          mv = memo.value;
          clearTimeout(mt);
          mt = setTimeout(function () { mt = null; put({ memo: mv }); }, 600);
        };
        layerFlush = function () {
          fw.flush();
          if (mt) { clearTimeout(mt); mt = null; put({ memo: mv }); }
        };
        wireVoice("camVoice", "camMemo");
      });
    }

    function shoot() {
      if (busy || !stream) return;
      busy = true;
      var v = $("camV");
      var w = v.videoWidth, h = v.videoHeight;
      if (!w || !h) { busy = false; return; }
      var c = document.createElement("canvas");
      c.width = w; c.height = h;
      c.getContext("2d").drawImage(v, 0, 0, w, h);
      var f = $("camF");
      if (f) { f.className = "camflash"; void f.offsetWidth; f.className = "camflash go"; }
      c.toBlob(function (b) {
        busy = false;
        if (!b) { toast("撮影できませんでした。", true); return; }
        count++;
        var shot = { url: URL.createObjectURL(b), rec: null };
        if (last) { try { URL.revokeObjectURL(last.url); } catch (e) {} }
        last = shot;
        /* 押した瞬間の入れ先とブランドで保存する。あとで替えても、撮ったものは動かない */
        var where = exAt, tags = brand ? [brand] : [];
        shot.wait = chain = chain.then(function () {
          var ex = exById(where);
          return (ex ? Promise.resolve(ex) : inboxFolder()).then(function (ex) {
            if (!where || !exById(where)) {
              where = ex.id;
              if (!exAt || !exById(exAt)) { exAt = ex.id; paintWhere(); }
            }
            return savePhoto(b, ex.id, tags, 0);
          });
        }).then(function (rec) {
          /* 入れ先は、札で選んだときだけ覚える。フォルダの中から開いて
             1枚足しただけで、決めておいた入れ先が替わらないように */
          saved++; shot.rec = rec;
          paintTray();
          return rec;
        }, function (e) {
          failed++;
          toast(why(e), true);
          paintTray();
          return null;
        });
        paintTray();
      }, "image/jpeg", 0.92);
    }

    /* 閉じる。保存の途中なら、終わるのを待ってから画面を描き直す。
       open を立てると、撮ったフォルダを開く */
    function leave(openIt) {
      unlayer();
      var n = count;
      shutdown();
      if (!n) return;
      chain.then(function () {
        var go = openIt && exAt && exById(exAt) ? openFolder(exAt) : Promise.resolve(paint());
        return go.then(function () {
          gauge();
          if (failed) toast(failed + " 枚を保存できませんでした。", true);
          else toast(saved + " 枚を「" + whereName() + "」に保存しました");
        });
      });
    }

    function shutdown() {
      closed = true;
      if (stream) stream.getTracks().forEach(function (t) { t.stop(); });
      stream = null;
      if (last) { try { URL.revokeObjectURL(last.url); } catch (e) {} }
      box.className = "cam";
      box.innerHTML = "";
      document.body.style.overflow = "";
      placeQuick();
    }
  }

  /* タグを押したら、棚に戻ってそのタグで全フォルダから集める */
  function searchByTag(t) {
    closeSheet();
    curCat = "all";
    goShelf().then(function () {
      shelfTag = t;
      paintStage();
    });
  }
})();
