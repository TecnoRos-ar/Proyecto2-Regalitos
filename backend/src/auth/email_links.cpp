// src/auth/email_links.cpp
#include "auth/email_links.hpp"
#include "config.hpp"

#include <sodium.h>
#include <iostream>
#include <thread>

namespace auth::links {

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

} // namespace auth::links
