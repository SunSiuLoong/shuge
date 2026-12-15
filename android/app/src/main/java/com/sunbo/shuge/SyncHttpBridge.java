package com.sunbo.shuge;

import android.webkit.JavascriptInterface;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.Charset;
import java.util.Iterator;

/**
 * 同步 HTTP 桥，给订阅源的 legado 引导 JS 用。
 *
 * 为什么需要它：引导型订阅源（地址发布页类）的 JS 是同步风格写的——
 * java.ajax(url) 拿正文、Jsoup.connect(url).execute() 测速。WebView 里的同步 XHR
 * 受同源策略限制，对方站点没给 CORS 头就直接 NetworkError，测速等于全灭，
 * 引导 JS 只好退回默认域名。而原生 HttpURLConnection 没有这层限制。
 *
 * 实现取向：只做 GET，结果用 JSON 信封返回（不抛异常——JavascriptInterface 里抛出的
 * 异常 JS 拿不到原因，只会变成 undefined）。Chrome 里的 JS 线程是独立线程，阻塞在
 * 这里不会卡主线程。
 */
public class SyncHttpBridge {

    // 这两个值直接决定拉取时界面卡多久：引导脚本会逐个试候选域名，卡住的候选要等满超时才放行。
    // 别压太狠——1.5s/4s 实测会把还活着的镜像站一起判死，先给 4s/8s。
    private static final int CONNECT_TIMEOUT = 4000;
    private static final int READ_TIMEOUT = 8000;
    private static final String UA =
            "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) "
                    + "Chrome/124.0.0.0 Mobile Safari/537.36";

    @JavascriptInterface
    public String get(String url, String headersJson) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(CONNECT_TIMEOUT);
            conn.setReadTimeout(READ_TIMEOUT);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestProperty("User-Agent", UA);
            if (headersJson != null && headersJson.length() > 2) {
                JSONObject h = new JSONObject(headersJson);
                Iterator<String> it = h.keys();
                while (it.hasNext()) {
                    String k = it.next();
                    try {
                        conn.setRequestProperty(k, h.optString(k));
                    } catch (Exception ignored) {
                        // 非法头名直接跳过，别让整次请求失败
                    }
                }
            }

            int code = conn.getResponseCode();
            InputStream in = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
            String body = in == null ? "" : readAll(in, charsetOf(conn.getContentType()));

            JSONObject out = new JSONObject();
            out.put("ok", code >= 200 && code < 400);
            out.put("status", code);
            out.put("body", body);
            return out.toString();
        } catch (Exception e) {
            try {
                JSONObject out = new JSONObject();
                out.put("ok", false);
                out.put("status", 0);
                out.put("body", "");
                out.put("error", e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage());
                return out.toString();
            } catch (Exception ignored) {
                return "{\"ok\":false,\"status\":0,\"body\":\"\"}";
            }
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static String charsetOf(String contentType) {
        if (contentType != null) {
            int i = contentType.toLowerCase().indexOf("charset=");
            if (i >= 0) {
                String cs = contentType.substring(i + 8).split(";")[0].trim().replace("\"", "");
                try {
                    if (Charset.isSupported(cs)) return cs;
                } catch (Exception ignored) {
                    // 落到默认
                }
            }
        }
        return "UTF-8";
    }

    private static String readAll(InputStream in, String charset) throws Exception {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        byte[] chunk = new byte[8192];
        int n;
        while ((n = in.read(chunk)) > 0) buf.write(chunk, 0, n);
        in.close();
        return new String(buf.toByteArray(), charset);
    }
}