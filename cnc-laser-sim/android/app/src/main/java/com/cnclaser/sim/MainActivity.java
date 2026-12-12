package com.cnclaser.sim;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.database.Cursor;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.view.View;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.Charset;

/**
 * Hosts the offline web app (assets/www) in a WebView and adds the native
 * pieces a browser page cannot do on Android: picking files, saving files
 * with the system "Save as" screen, and opening files shared from other apps.
 */
public class MainActivity extends Activity {
    private static final int REQ_OPEN = 1;
    private static final int REQ_SAVE = 2;
    private static final String START_URL = "file:///android_asset/www/index.html";

    private WebView web;
    private ValueCallback<Uri[]> fileCallback;
    private byte[] pendingSave;
    private boolean pageReady = false;
    private Uri pendingOpen;

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        try {
            web = new WebView(this);
        } catch (Throwable e) {
            // no usable WebView (missing, disabled or in the middle of an update)
            web = null;
            showWebViewProblem("เครื่องนี้ไม่มี Android System WebView ที่ใช้งานได้ (อาจถูกปิดไว้หรือกำลังอัปเดต)");
            return;
        }
        web.setBackgroundColor(Color.parseColor("#0B1220"));
        web.setOverScrollMode(View.OVER_SCROLL_NEVER);
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(true);
        s.setAllowContentAccess(true);
        s.setMediaPlaybackRequiresUserGesture(true);
        s.setBuiltInZoomControls(false);
        s.setSupportZoom(false);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setTextZoom(100);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.JELLY_BEAN) {
            s.setAllowFileAccessFromFileURLs(true);
        }

        web.addJavascriptInterface(new Bridge(), "AndroidBridge");
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return handleExternal(request.getUrl());
            }

            @SuppressWarnings("deprecation")
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return handleExternal(Uri.parse(url));
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                pageReady = true;
                if (pendingOpen != null) {
                    Uri u = pendingOpen;
                    pendingOpen = null;
                    openInApp(u);
                }
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = callback;
                Intent i = new Intent(Intent.ACTION_GET_CONTENT);
                i.addCategory(Intent.CATEGORY_OPENABLE);
                i.setType("*/*");
                try {
                    startActivityForResult(Intent.createChooser(i, "เลือกไฟล์"), REQ_OPEN);
                } catch (ActivityNotFoundException e) {
                    fileCallback = null;
                    return false;
                }
                return true;
            }
        });

        int ver = webViewMajorVersion(s.getUserAgentString());
        if (ver > 0 && ver < MIN_WEBVIEW) {
            showWebViewProblem("Android System WebView ในเครื่องนี้เป็นรุ่น " + ver + " ซึ่งเก่าเกินไป (ต้องรุ่น " + MIN_WEBVIEW + " ขึ้นไป)");
        }
        if (savedInstanceState != null) {
            web.restoreState(savedInstanceState);
        } else {
            web.loadUrl(START_URL);
        }
        handleIntent(getIntent());
    }

    /** Oldest Chrome/WebView major version that runs the app (ES2015 + WebGL). */
    private static final int MIN_WEBVIEW = 51;

    private static int webViewMajorVersion(String ua) {
        if (ua == null) return 0;
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("Chrome/(\\d+)").matcher(ua);
        return m.find() ? Integer.parseInt(m.group(1)) : 0;
    }

    /** Explains how to fix an old or missing WebView, with a button to its Play Store page. */
    private void showWebViewProblem(String why) {
        new android.app.AlertDialog.Builder(this)
            .setTitle("ต้องอัปเดต WebView")
            .setMessage(why + "\n\nวิธีแก้: เปิด Play Store ค้นหา \"Android System WebView\" และ \"Chrome\" แล้วกดอัปเดต (หรือเปิดใช้งาน) จากนั้นเปิดแอปนี้ใหม่\n\nหรือใช้ไฟล์ G-code-Sim-3D.html เปิดในเบราว์เซอร์ Chrome / Firefox แทนได้")
            .setPositiveButton("เปิด Play Store", (d, w) -> openStore("com.google.android.webview"))
            .setNegativeButton(web == null ? "ปิด" : "ใช้ต่อ", (d, w) -> { if (web == null) finish(); })
            .setCancelable(web != null)
            .show();
    }

    private void openStore(String pkg) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=" + pkg)));
        } catch (ActivityNotFoundException e) {
            try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse("https://play.google.com/store/apps/details?id=" + pkg))); }
            catch (ActivityNotFoundException ignored) { }
        }
    }

    private boolean handleExternal(Uri uri) {
        String scheme = uri.getScheme();
        if ("file".equals(scheme)) return false;
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri));
        } catch (ActivityNotFoundException ignored) { }
        return true;
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        handleIntent(intent);
    }

    private void handleIntent(Intent intent) {
        if (intent == null || web == null) return;
        Uri uri = null;
        if (Intent.ACTION_VIEW.equals(intent.getAction())) uri = intent.getData();
        else if (Intent.ACTION_SEND.equals(intent.getAction())) {
            Object extra = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (extra instanceof Uri) uri = (Uri) extra;
            else {
                String text = intent.getStringExtra(Intent.EXTRA_TEXT);
                if (text != null) { sendToPage("shared.gcode", text); return; }
            }
        }
        if (uri == null) return;
        if (pageReady) openInApp(uri); else pendingOpen = uri;
    }

    private void openInApp(Uri uri) {
        try {
            String text = new String(readAll(uri), Charset.forName("UTF-8"));
            sendToPage(displayName(uri), text);
        } catch (Exception e) {
            Toast.makeText(this, "เปิดไฟล์ไม่ได้: " + e.getMessage(), Toast.LENGTH_LONG).show();
        }
    }

    private void sendToPage(String name, String text) {
        String js = "window.__openFromAndroid && window.__openFromAndroid(" + JSONObject.quote(name) + "," + JSONObject.quote(text) + ")";
        web.evaluateJavascript(js, null);
    }

    private byte[] readAll(Uri uri) throws Exception {
        InputStream in = getContentResolver().openInputStream(uri);
        if (in == null) throw new Exception("no stream");
        try {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[65536];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            return out.toByteArray();
        } finally {
            in.close();
        }
    }

    private String displayName(Uri uri) {
        String name = null;
        try {
            Cursor c = getContentResolver().query(uri, null, null, null, null);
            if (c != null) {
                int idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (idx >= 0 && c.moveToFirst()) name = c.getString(idx);
                c.close();
            }
        } catch (Exception ignored) { }
        if (name == null) name = uri.getLastPathSegment();
        return name == null ? "file.nc" : name;
    }

    /** Methods callable from JavaScript as window.AndroidBridge.* */
    private class Bridge {
        @JavascriptInterface
        public void saveFile(final String name, final String content, final String mime) {
            startSave(name, content.getBytes(Charset.forName("UTF-8")), mime);
        }

        @JavascriptInterface
        public void saveBase64(final String name, final String b64, final String mime) {
            startSave(name, Base64.decode(b64, Base64.DEFAULT), mime);
        }

        @JavascriptInterface
        public String platform() { return "android"; }
    }

    private void startSave(final String name, final byte[] data, final String mime) {
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                pendingSave = data;
                Intent i = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                i.addCategory(Intent.CATEGORY_OPENABLE);
                i.setType(mime == null || mime.isEmpty() ? "text/plain" : mime);
                i.putExtra(Intent.EXTRA_TITLE, name);
                try {
                    startActivityForResult(i, REQ_SAVE);
                } catch (ActivityNotFoundException e) {
                    pendingSave = null;
                    Toast.makeText(MainActivity.this, "อุปกรณ์นี้ไม่รองรับการบันทึกไฟล์", Toast.LENGTH_LONG).show();
                }
            }
        });
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_OPEN) {
            if (fileCallback == null) return;
            Uri[] result = null;
            if (resultCode == RESULT_OK && data != null && data.getData() != null) result = new Uri[]{data.getData()};
            fileCallback.onReceiveValue(result);
            fileCallback = null;
        } else if (requestCode == REQ_SAVE) {
            byte[] bytes = pendingSave;
            pendingSave = null;
            if (resultCode != RESULT_OK || data == null || data.getData() == null || bytes == null) return;
            try {
                OutputStream out = getContentResolver().openOutputStream(data.getData(), "wt");
                if (out == null) throw new Exception("no stream");
                out.write(bytes);
                out.close();
                Toast.makeText(this, "บันทึกไฟล์แล้ว", Toast.LENGTH_SHORT).show();
            } catch (Exception e) {
                Toast.makeText(this, "บันทึกไม่สำเร็จ: " + e.getMessage(), Toast.LENGTH_LONG).show();
            }
        }
    }

    @SuppressWarnings("deprecation")
    @Override
    public void onBackPressed() {
        if (web == null) { super.onBackPressed(); return; }
        web.evaluateJavascript(
            "(function(){var d=document.querySelector('dialog[open]');if(d){d.close();return 1}" +
            "var m=document.getElementById('main');if(m&&m.dataset.panel!=='view'&&window.matchMedia('(max-width: 860px)').matches){" +
            "var b=document.querySelector('#mobnav [data-panel=view]');if(b){b.click();return 1}}return 0})()",
            new ValueCallback<String>() {
                @Override
                public void onReceiveValue(String v) {
                    if (!"1".equals(v)) MainActivity.super.onBackPressed();
                }
            });
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (web != null) web.saveState(outState);
    }

    @Override
    protected void onPause() { super.onPause(); if (web != null) web.onPause(); }

    @Override
    protected void onResume() { super.onResume(); if (web != null) web.onResume(); }

    @Override
    protected void onDestroy() {
        if (web != null) web.destroy();
        super.onDestroy();
    }
}
