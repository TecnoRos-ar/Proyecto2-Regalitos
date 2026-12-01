// src/auth/crypto.cpp
#include "auth/crypto.hpp"
#include <sodium.h>
#include <openssl/evp.h>
#include <openssl/hmac.h>
#include <openssl/rand.h>
#include <chrono>
#include <cstdio>
#include <stdexcept>
#include <vector>

namespace auth::crypto {

void init() {
    if (sodium_init() < 0) throw std::runtime_error("sodium_init failed");
}

// ---------- password ----------
std::string hash_password(const std::string& password) {
    char out[crypto_pwhash_STRBYTES];
    if (crypto_pwhash_str(
            out, password.c_str(), password.size(),
            crypto_pwhash_OPSLIMIT_INTERACTIVE,
            crypto_pwhash_MEMLIMIT_INTERACTIVE) != 0)
        throw std::runtime_error("hash_password failed");
    return std::string(out);
}

bool verify_password(const std::string& password, const std::string& hash) {
    return crypto_pwhash_str_verify(
        hash.c_str(), password.c_str(), password.size()) == 0;
}

// ---------- base64url ----------
static std::string b64enc(const std::string& in) {
    std::string out;
    out.resize(4 * ((in.size() + 2) / 3) + 1);
    int n = EVP_EncodeBlock(
        reinterpret_cast<unsigned char*>(out.data()),
        reinterpret_cast<const unsigned char*>(in.data()), (int)in.size());
    out.resize(n);
    for (auto& c : out) {
        if (c == '+') c = '-';
        else if (c == '/') c = '_';
    }
    while (!out.empty() && out.back() == '=') out.pop_back();
    return out;
}
static std::string b64dec(const std::string& in) {
    std::string s = in;
    for (auto& c : s) { if (c == '-') c = '+'; else if (c == '_') c = '/'; }
    while (s.size() % 4) s.push_back('=');
    std::string out;
    out.resize(3 * (s.size() / 4) + 4);
    int n = EVP_DecodeBlock(
        reinterpret_cast<unsigned char*>(out.data()),
        reinterpret_cast<const unsigned char*>(s.data()), (int)s.size());
    if (n < 0) return {};
    int pad = 0;
    for (int i = (int)s.size() - 1; i >= 0 && s[i] == '='; --i) ++pad;
    out.resize(n - pad);
    return out;
}

// ---------- HMAC ----------
static std::string hmac_sha256(const std::string& key, const std::string& data) {
    unsigned char out[EVP_MAX_MD_SIZE];
    unsigned int len = 0;
    HMAC(EVP_sha256(), key.data(), (int)key.size(),
         reinterpret_cast<const unsigned char*>(data.data()),
         data.size(), out, &len);
    return std::string(reinterpret_cast<char*>(out), len);
}

// ---------- JWT HS256 ----------
std::string jwt_sign(const nlohmann::json& payload, const std::string& secret) {
    nlohmann::json header = {{"alg","HS256"},{"typ","JWT"}};
    auto h = b64enc(header.dump());
    auto p = b64enc(payload.dump());
    auto input = h + "." + p;
    auto sig = b64enc(hmac_sha256(secret, input));
    return input + "." + sig;
}
std::optional<nlohmann::json> jwt_verify(const std::string& token,
                                         const std::string& secret) {
    auto dot1 = token.find('.');
    if (dot1 == std::string::npos) return std::nullopt;
    auto dot2 = token.find('.', dot1 + 1);
    if (dot2 == std::string::npos) return std::nullopt;
    auto input = token.substr(0, dot2);
    auto sig_in = token.substr(dot2 + 1);
    auto expected = b64enc(hmac_sha256(secret, input));
    if (expected.size() != sig_in.size() ||
        sodium_memcmp(expected.data(), sig_in.data(), expected.size()) != 0)
        return std::nullopt;
    auto payload = b64dec(token.substr(dot1 + 1, dot2 - dot1 - 1));
    try {
        auto j = nlohmann::json::parse(payload);
        if (j.contains("exp") && (time_t)j["exp"].get<int64_t>() < std::time(nullptr))
            return std::nullopt;
        return j;
    } catch (...) { return std::nullopt; }
}

} // namespace auth::crypto
