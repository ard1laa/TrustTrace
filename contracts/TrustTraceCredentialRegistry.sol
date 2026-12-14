// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/**
 * @title TrustTraceCredentialRegistry (Stage 7)
 * @notice Status and anchoring layer for TrustTrace credentials on a permissioned
 *         Hyperledger Besu (IBFT 2.0) network.
 *
 * What this contract stores — and nothing else:
 *   credentialRef   bytes32  SHA-256 of the credential's pseudonymous subject reference
 *                            (a random per-credential DID; no personal data)
 *   credentialHash  bytes32  SHA-256 of the canonical Credential v2 (docs/STAGE5.md §3)
 *   institutionRef  bytes32  SHA-256 of the issuing institution's DID (public, not personal)
 *   issuer          address  the institution's registered issuer account
 *   issuedAt / statusChangedAt, status
 *
 * There are no string parameters, fields, events or error arguments at all, so no
 * name, student ID, email, phone, IC/passport number, free-text reason or file can be
 * written here. The P-256 signature of the credential (Stage 5) remains the proof of
 * its authenticity; this registry records that it was issued and whether it is
 * currently revoked. It does not prove a real-world certificate is genuine.
 *
 * Access control:
 *   admin   — the TrustTrace platform (Platform Operator workflow): registers issuer
 *             accounts for institutions, enables/disables them, may revoke/reinstate.
 *             Nobody can register themselves.
 *   issuer  — an enabled institution account: issues credentials for ITS institution
 *             only (taken from its registration, never from a parameter), and revokes
 *             or reinstates its own institution's credentials.
 */
contract TrustTraceCredentialRegistry {
    enum Status {
        None,
        Active,
        Revoked
    }

    struct Issuer {
        bytes32 institutionRef;
        bool enabled;
        bool registered;
    }

    struct Record {
        bytes32 credentialHash;
        bytes32 institutionRef;
        address issuer;
        uint64 issuedAt;
        uint64 statusChangedAt;
        Status status;
    }

    address public admin;
    uint256 public credentialCount;
    mapping(address => Issuer) public issuers;
    mapping(bytes32 => Record) private records; // credentialRef => record
    mapping(bytes32 => bytes32) public refByHash; // credentialHash => credentialRef

    event AdminTransferred(address indexed previousAdmin, address indexed newAdmin);
    event IssuerRegistered(address indexed issuer, bytes32 indexed institutionRef);
    event IssuerEnabled(address indexed issuer, bool enabled);
    event CredentialIssued(bytes32 indexed credentialRef, bytes32 indexed credentialHash, bytes32 indexed institutionRef, address issuer);
    event CredentialRevoked(bytes32 indexed credentialRef, bytes32 indexed institutionRef, address by);
    event CredentialReinstated(bytes32 indexed credentialRef, bytes32 indexed institutionRef, address by);

    error NotAdmin();
    error NotAuthorizedIssuer();
    error IssuerAlreadyRegistered();
    error UnknownIssuer();
    error InvalidValue();
    error CredentialAlreadyRegistered();
    error HashAlreadyRegistered();
    error UnknownCredential();
    error NotSameInstitution();
    error AlreadyRevoked();
    error NotRevoked();

    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAdmin();
        _;
    }

    constructor() {
        admin = msg.sender;
        emit AdminTransferred(address(0), msg.sender);
    }

    // ------------------------------------------------------------------ admin

    function transferAdmin(address newAdmin) external onlyAdmin {
        if (newAdmin == address(0)) revert InvalidValue();
        emit AdminTransferred(admin, newAdmin);
        admin = newAdmin;
    }

    function registerIssuer(address issuer, bytes32 institutionRef) external onlyAdmin {
        if (issuer == address(0) || institutionRef == bytes32(0)) revert InvalidValue();
        if (issuers[issuer].registered) revert IssuerAlreadyRegistered();
        issuers[issuer] = Issuer({institutionRef: institutionRef, enabled: true, registered: true});
        emit IssuerRegistered(issuer, institutionRef);
    }

    function setIssuerEnabled(address issuer, bool enabled) external onlyAdmin {
        if (!issuers[issuer].registered) revert UnknownIssuer();
        issuers[issuer].enabled = enabled;
        emit IssuerEnabled(issuer, enabled);
    }

    // ---------------------------------------------------------------- issuers

    function _enabledIssuer() private view returns (Issuer storage i) {
        i = issuers[msg.sender];
        if (!i.registered || !i.enabled) revert NotAuthorizedIssuer();
    }

    function issueCredential(bytes32 credentialRef, bytes32 credentialHash) external {
        Issuer storage i = _enabledIssuer();
        if (credentialRef == bytes32(0) || credentialHash == bytes32(0)) revert InvalidValue();
        if (records[credentialRef].status != Status.None) revert CredentialAlreadyRegistered();
        if (refByHash[credentialHash] != bytes32(0)) revert HashAlreadyRegistered();
        uint64 nowTs = uint64(block.timestamp);
        records[credentialRef] = Record({
            credentialHash: credentialHash,
            institutionRef: i.institutionRef,
            issuer: msg.sender,
            issuedAt: nowTs,
            statusChangedAt: nowTs,
            status: Status.Active
        });
        refByHash[credentialHash] = credentialRef;
        credentialCount += 1;
        emit CredentialIssued(credentialRef, credentialHash, i.institutionRef, msg.sender);
    }

    // The admin, or an enabled issuer of the same institution.
    function _authorizeChange(Record storage r) private view {
        if (r.status == Status.None) revert UnknownCredential();
        if (msg.sender == admin) return;
        Issuer storage i = _enabledIssuer();
        if (i.institutionRef != r.institutionRef) revert NotSameInstitution();
    }

    function revokeCredential(bytes32 credentialRef) external {
        Record storage r = records[credentialRef];
        _authorizeChange(r);
        if (r.status == Status.Revoked) revert AlreadyRevoked();
        r.status = Status.Revoked;
        r.statusChangedAt = uint64(block.timestamp);
        emit CredentialRevoked(credentialRef, r.institutionRef, msg.sender);
    }

    function reinstateCredential(bytes32 credentialRef) external {
        Record storage r = records[credentialRef];
        _authorizeChange(r);
        if (r.status != Status.Revoked) revert NotRevoked();
        r.status = Status.Active;
        r.statusChangedAt = uint64(block.timestamp);
        emit CredentialReinstated(credentialRef, r.institutionRef, msg.sender);
    }

    // ------------------------------------------------------------------ views

    function getCredential(bytes32 credentialRef) external view returns (Record memory) {
        return records[credentialRef];
    }

    /// @return registered  a record exists for this reference
    /// @return hashMatches the recorded hash equals `credentialHash`
    /// @return active      registered, matching and not revoked
    function verifyCredential(bytes32 credentialRef, bytes32 credentialHash)
        external
        view
        returns (bool registered, bool hashMatches, bool active)
    {
        Record storage r = records[credentialRef];
        registered = r.status != Status.None;
        hashMatches = registered && r.credentialHash == credentialHash;
        active = hashMatches && r.status == Status.Active;
    }
}
