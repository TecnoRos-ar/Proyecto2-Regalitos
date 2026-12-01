// src/auth/email_links.cpp
#include "auth/email_links.hpp"
#include "config.hpp"
#include "db/pool.hpp"

#include <sodium.h>
#include <iostream>
#include <thread>

namespace auth::links {

static const int VERIFY_TTL_HOURS   = 48;
static const int VERIFY_MAX_PER_HOUR = 3;

std::string random_token() {
    unsigned char buf[32];
    randombytes_buf(buf, sizeof buf);
    char hex[sizeof buf * 2 + 1];
    sodium_bin2hex(hex, sizeof hex, buf, sizeof buf);
    return hex;
}

std::string sha256_hex(const std::string& s) {
    unsigned char out[crypto_hash_sha256_BYTES];
    crypto_hash_sha256(out, reinterpret_cast<const unsigned char*>(s.data()), s.size());
    char hex[sizeof out * 2 + 1];
    sodium_bin2hex(hex, sizeof hex, out, sizeof out);
    return hex;
}

bool is_hex64(const std::string& s) {
    if (s.size() != 64) return false;
    for (char c : s)
        if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
    return true;
}

std::string base_url() {
    auto u = env("APP_URL", "");
    if (u.empty()) u = env("RENDER_EXTERNAL_URL", "");
    while (!u.empty() && u.back() == '/') u.pop_back();
    return u;
}

void send_in_background(const mail::Message& m, const std::string& link, const std::string& tag) {
    std::thread([m, link, tag] {
        if (!mail::configured()) {
            if (env("MAIL_PROVIDER", "") == "log")
                std::cout << "[" << tag << "] MAIL_PROVIDER=log. Enlace (solo para pruebas): "
                          << link << std::endl;
            else
                std::cerr << "[" << tag << "] Correo sin configurar: el enlace no se envió. "
                             "Configurá MAIL_PROVIDER, MAIL_API_KEY y MAIL_FROM.\n";
            return;
        }
        std::string err;
        if (!mail::send(m, err))
            std::cerr << "[" << tag << "] No se pudo enviar el mail: " << err << "\n";
    }).detach();
}

static mail::Message verification_email(const std::string& to, const std::string& link) {
    mail::Message m;
    m.to = to;
    m.subject = "Confirmá tu correo en Regalitos";
    m.text =
        "Hola,\n\n"
        "Para terminar de crear tu cuenta de Regalitos, abrí este enlace (vence en 48 horas):\n\n" +
        link + "\n\n"
        "Si no creaste una cuenta, ignorá este mail.\n";
    m.html =
        "<div style=\"font-family:system-ui,sans-serif;font-size:15px;color:#182036;max-width:480px\">"
        "<h2 style=\"margin:0 0 12px\">Confirmá tu correo</h2>"
        "<p>Para terminar de crear tu cuenta de Regalitos, tocá el botón:</p>"
        "<p><a href=\"" + link + "\" style=\"display:inline-block;background:#2B78C9;color:#fff;"
        "padding:12px 18px;border-radius:10px;text-decoration:none;font-weight:600\">"
        "Confirmar mi correo</a></p>"
        "<p style=\"color:#5B6480;font-size:13px\">El enlace vence en 48 horas.<br>"
        "Si no creaste una cuenta, ignorá este mail.</p></div>";
    return m;
}

void queue_verification(pqxx::work& tx, const std::string& user_id, const std::string& email) {
    auto recent = db::exec(tx,
        "SELECT count(*) FROM email_verifications "
        "WHERE user_id = $1 AND created_at > now() - interval '1 hour'", user_id)[0][0].as<int>();
    if (recent >= VERIFY_MAX_PER_HOUR) return;
    auto base = base_url();
    if (base.empty()) {
        std::cerr << "[verificacion] Falta APP_URL: no se puede armar el enlace.\n";
        return;
    }
    auto token = random_token();
    db::exec(tx,
        "INSERT INTO email_verifications (token_hash, user_id, expires_at) "
        "VALUES ($1, $2, now() + make_interval(hours => $3))",
        sha256_hex(token), user_id, VERIFY_TTL_HOURS);
    auto link = base + "/verify?token=" + token;
    send_in_background(verification_email(email, link), link, "verificacion");
}

} // namespace auth::links
