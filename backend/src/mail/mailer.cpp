// src/mail/mailer.cpp
#include "mail/mailer.hpp"
#include "config.hpp"

#include <curl/curl.h>
#include <nlohmann/json.hpp>
#include <sodium.h>
#include <cstring>
#include <ctime>
#include <mutex>

namespace mail {

using njson = nlohmann::json;

static std::string provider() { return env("MAIL_PROVIDER", ""); }

bool configured() {
    auto p = provider();
    return (p == "resend" || p == "brevo" || p == "smtp") &&
           !env("MAIL_API_KEY", "").empty() &&
           !env("MAIL_FROM", "").empty();
}

// "Nombre <correo@dominio>" -> {nombre, correo}. Sin "<>": nombre vacío.
static std::pair<std::string, std::string> split_from(const std::string& from) {
    auto lt = from.find('<');
    auto gt = from.find('>', lt == std::string::npos ? 0 : lt);
    if (lt == std::string::npos || gt == std::string::npos) return {"", from};
    std::string name = from.substr(0, lt);
    while (!name.empty() && (name.back() == ' ' || name.back() == '"')) name.pop_back();
    while (!name.empty() && (name.front() == ' ' || name.front() == '"')) name.erase(0, 1);
    return {name, from.substr(lt + 1, gt - lt - 1)};
}

static size_t collect(char* ptr, size_t size, size_t n, void* out) {
    static_cast<std::string*>(out)->append(ptr, size * n);
    return size * n;
}

static std::string b64(const std::string& in) {
    std::string out(sodium_base64_ENCODED_LEN(in.size(), sodium_base64_VARIANT_ORIGINAL), '\0');
    sodium_bin2base64(out.data(), out.size(), reinterpret_cast<const unsigned char*>(in.data()), in.size(),
                      sodium_base64_VARIANT_ORIGINAL);
    out.resize(std::strlen(out.c_str()));
    return out;
}

// Cuerpo en base64 con líneas de 76 caracteres (RFC 2045).
static std::string b64_lines(const std::string& in) {
    std::string e = b64(in), out;
    for (size_t i = 0; i < e.size(); i += 76) out += e.substr(i, 76) + "\r\n";
    return out;
}

static bool tiene_salto(const std::string& s) { return s.find_first_of("\r\n") != std::string::npos; }

struct Lectura { const std::string* data; size_t pos; };
static size_t leer(char* buf, size_t size, size_t n, void* ud) {
    auto* l = static_cast<Lectura*>(ud);
    size_t k = std::min(size * n, l->data->size() - l->pos);
    std::memcpy(buf, l->data->data() + l->pos, k);
    l->pos += k;
    return k;
}

static bool send_smtp(const Message& m, std::string& error) {
    const auto from = env("MAIL_FROM", "");
    auto [name, addr] = split_from(from);
    if (tiene_salto(m.to) || tiene_salto(m.subject) || tiene_salto(from)) { error = "encabezado inválido"; return false; }

    char fecha[64];
    std::time_t t = std::time(nullptr);
    std::tm tm{};
    gmtime_r(&t, &tm);
    std::strftime(fecha, sizeof fecha, "%a, %d %b %Y %H:%M:%S +0000", &tm);
    unsigned char rnd[12];
    randombytes_buf(rnd, sizeof rnd);
    char hex[25];
    sodium_bin2hex(hex, sizeof hex, rnd, sizeof rnd);
    const std::string borde = std::string("=_regalitos_") + hex;
    const auto dominio = addr.substr(addr.find('@') + 1);

    std::string msg;
    msg += "Date: " + std::string(fecha) + "\r\n";
    msg += "From: " + (name.empty() ? addr : "=?UTF-8?B?" + b64(name) + "?= <" + addr + ">") + "\r\n";
    msg += "To: <" + m.to + ">\r\n";
    msg += "Subject: =?UTF-8?B?" + b64(m.subject) + "?=\r\n";
    msg += "Message-ID: <" + std::string(hex) + "@" + dominio + ">\r\n";
    msg += "MIME-Version: 1.0\r\n";
    msg += "Content-Type: multipart/alternative; boundary=\"" + borde + "\"\r\n\r\n";
    msg += "--" + borde + "\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n" + b64_lines(m.text);
    msg += "--" + borde + "\r\nContent-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n" + b64_lines(m.html);
    msg += "--" + borde + "--\r\n";

    const auto url  = env("MAIL_SMTP_URL", "smtps://smtp.gmail.com:465");
    std::string user = env("MAIL_SMTP_USER", "");
    if (user.empty()) user = addr;
    const auto pass = env("MAIL_API_KEY", "");
    Lectura lectura{&msg, 0};
    curl_slist* rcpt = curl_slist_append(nullptr, ("<" + m.to + ">").c_str());
    CURL* c = curl_easy_init();
    if (!c) { curl_slist_free_all(rcpt); error = "curl_easy_init falló"; return false; }
    curl_easy_setopt(c, CURLOPT_URL, url.c_str());
    if (env("MAIL_SMTP_TLS", "required") != "none") curl_easy_setopt(c, CURLOPT_USE_SSL, (long)CURLUSESSL_ALL);
    curl_easy_setopt(c, CURLOPT_USERNAME, user.c_str());
    curl_easy_setopt(c, CURLOPT_PASSWORD, pass.c_str());
    curl_easy_setopt(c, CURLOPT_MAIL_FROM, ("<" + addr + ">").c_str());
    curl_easy_setopt(c, CURLOPT_MAIL_RCPT, rcpt);
    curl_easy_setopt(c, CURLOPT_READFUNCTION, leer);
    curl_easy_setopt(c, CURLOPT_READDATA, &lectura);
    curl_easy_setopt(c, CURLOPT_UPLOAD, 1L);
    curl_easy_setopt(c, CURLOPT_TIMEOUT, 20L);
    curl_easy_setopt(c, CURLOPT_NOSIGNAL, 1L);
    CURLcode rc = curl_easy_perform(c);
    curl_slist_free_all(rcpt);
    curl_easy_cleanup(c);
    if (rc != CURLE_OK) { error = std::string("SMTP: ") + curl_easy_strerror(rc); return false; }
    return true;
}

bool send(const Message& m, std::string& error) {
    if (!configured()) { error = "proveedor de mail no configurado"; return false; }

    static std::once_flag once;
    std::call_once(once, [] { curl_global_init(CURL_GLOBAL_DEFAULT); });

    const auto p    = provider();
    if (p == "smtp") return send_smtp(m, error);
    const auto key  = env("MAIL_API_KEY", "");
    const auto from = env("MAIL_FROM", "");

    std::string url;
    njson body;
    curl_slist* headers = nullptr;
    headers = curl_slist_append(headers, "Content-Type: application/json");
    headers = curl_slist_append(headers, "Accept: application/json");

    if (p == "resend") {
        url  = env("MAIL_API_URL", "https://api.resend.com/emails");
        body = {{"from", from}, {"to", njson::array({m.to})},
                {"subject", m.subject}, {"html", m.html}, {"text", m.text}};
        headers = curl_slist_append(headers, ("Authorization: Bearer " + key).c_str());
    } else {  // brevo
        url = env("MAIL_API_URL", "https://api.brevo.com/v3/smtp/email");
        auto [name, email] = split_from(from);
        njson sender = {{"email", email}};
        if (!name.empty()) sender["name"] = name;
        body = {{"sender", sender}, {"to", njson::array({{{"email", m.to}}})},
                {"subject", m.subject}, {"htmlContent", m.html},
                {"textContent", m.text}};
        headers = curl_slist_append(headers, ("api-key: " + key).c_str());
    }

    const std::string payload = body.dump();
    std::string response;
    CURL* c = curl_easy_init();
    if (!c) { curl_slist_free_all(headers); error = "curl_easy_init falló"; return false; }
    curl_easy_setopt(c, CURLOPT_URL, url.c_str());
    curl_easy_setopt(c, CURLOPT_HTTPHEADER, headers);
    curl_easy_setopt(c, CURLOPT_POSTFIELDS, payload.c_str());
    curl_easy_setopt(c, CURLOPT_POSTFIELDSIZE, (long)payload.size());
    curl_easy_setopt(c, CURLOPT_WRITEFUNCTION, collect);
    curl_easy_setopt(c, CURLOPT_WRITEDATA, &response);
    curl_easy_setopt(c, CURLOPT_TIMEOUT, 15L);
    curl_easy_setopt(c, CURLOPT_NOSIGNAL, 1L);

    CURLcode rc = curl_easy_perform(c);
    long status = 0;
    curl_easy_getinfo(c, CURLINFO_RESPONSE_CODE, &status);
    curl_easy_cleanup(c);
    curl_slist_free_all(headers);

    if (rc != CURLE_OK) { error = curl_easy_strerror(rc); return false; }
    if (status < 200 || status >= 300) {
        error = "HTTP " + std::to_string(status) + ": " + response.substr(0, 300);
        return false;
    }
    return true;
}

} // namespace mail
