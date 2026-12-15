// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IFileRegistry {
    function ownerOf(bytes32 fileId) external view returns (address);
    function exists(bytes32 fileId) external view returns (bool);
}

/// @title FileSharing
/// @notice Smart-contract based permission management. In Blockchain mode the
///         BlockShare coordinator asks this contract "may X read file F?"
///         before it fetches any chunk from the storage nodes.
contract FileSharing {
    enum Permission { NONE, READ, WRITE, OWNER }

    /// @dev expiresAt is unix seconds; 0 means the grant never expires.
    struct Grant {
        Permission permission;
        uint64 expiresAt;
    }

    IFileRegistry public immutable registry;

    mapping(bytes32 => mapping(address => Grant)) private grants;
    mapping(bytes32 => address[]) private granteeList;
    mapping(bytes32 => mapping(address => bool)) private granteeListed;
    mapping(address => bytes32[]) private sharedWith;
    mapping(address => mapping(bytes32 => bool)) private sharedListed;

    event AccessGranted(bytes32 indexed fileId, address indexed owner, address indexed grantee, Permission permission, uint64 expiresAt);
    event AccessRevoked(bytes32 indexed fileId, address indexed owner, address indexed grantee);

    modifier onlyFileOwner(bytes32 fileId) {
        require(registry.exists(fileId), "FileSharing: unknown file");
        require(registry.ownerOf(fileId) == msg.sender, "FileSharing: caller is not the file owner");
        _;
    }

    constructor(address fileRegistry) {
        registry = IFileRegistry(fileRegistry);
    }

    // ------------------------------------------------------------------ writes

    /// @notice Grant (or change) READ (1) / WRITE (2) access to `grantee`.
    ///         `expiresAt` is unix seconds; 0 keeps the grant forever, a future
    ///         timestamp makes it lapse automatically.
    function shareFile(bytes32 fileId, address grantee, Permission permission, uint64 expiresAt) public onlyFileOwner(fileId) {
        require(grantee != address(0), "FileSharing: grantee is the zero address");
        require(grantee != msg.sender, "FileSharing: owner already has full access");
        require(permission == Permission.READ || permission == Permission.WRITE, "FileSharing: invalid permission");
        require(expiresAt == 0 || expiresAt > block.timestamp, "FileSharing: expiry is in the past");

        grants[fileId][grantee] = Grant(permission, expiresAt);
        if (!granteeListed[fileId][grantee]) {
            granteeListed[fileId][grantee] = true;
            granteeList[fileId].push(grantee);
        }
        if (!sharedListed[grantee][fileId]) {
            sharedListed[grantee][fileId] = true;
            sharedWith[grantee].push(fileId);
        }
        emit AccessGranted(fileId, msg.sender, grantee, permission, expiresAt);
    }

    function updatePermission(bytes32 fileId, address grantee, Permission permission) external {
        require(grants[fileId][grantee].permission != Permission.NONE, "FileSharing: no existing grant");
        shareFile(fileId, grantee, permission, grants[fileId][grantee].expiresAt);
    }

    function revokeAccess(bytes32 fileId, address grantee) external onlyFileOwner(fileId) {
        require(grants[fileId][grantee].permission != Permission.NONE, "FileSharing: no existing grant");
        grants[fileId][grantee] = Grant(Permission.NONE, 0);
        emit AccessRevoked(fileId, msg.sender, grantee);
    }

    // ------------------------------------------------------------------- reads

    function checkPermission(bytes32 fileId, address user) public view returns (Permission) {
        if (!registry.exists(fileId)) return Permission.NONE;
        if (registry.ownerOf(fileId) == user) return Permission.OWNER;
        Grant memory g = grants[fileId][user];
        return _active(g) ? g.permission : Permission.NONE;
    }

    function canRead(bytes32 fileId, address user) external view returns (bool) {
        return checkPermission(fileId, user) != Permission.NONE;
    }

    function canWrite(bytes32 fileId, address user) external view returns (bool) {
        Permission p = checkPermission(fileId, user);
        return p == Permission.WRITE || p == Permission.OWNER;
    }

    /// @notice Raw grant record, even when it has already lapsed. The app uses
    ///         this to display expiries; access decisions use checkPermission.
    function getGrant(bytes32 fileId, address user) external view returns (Permission permission, uint64 expiresAt) {
        Grant memory g = grants[fileId][user];
        return (g.permission, g.expiresAt);
    }

    /// @notice Active grants of a file (excludes revoked and expired users).
    function getGrantees(bytes32 fileId) external view returns (address[] memory users, Permission[] memory permissions, uint64[] memory expiries) {
        address[] storage all = granteeList[fileId];
        uint256 count;
        for (uint256 i = 0; i < all.length; i++) {
            if (_active(grants[fileId][all[i]])) count++;
        }
        users = new address[](count);
        permissions = new Permission[](count);
        expiries = new uint64[](count);
        uint256 j;
        for (uint256 i = 0; i < all.length; i++) {
            Grant memory g = grants[fileId][all[i]];
            if (_active(g)) {
                users[j] = all[i];
                permissions[j] = g.permission;
                expiries[j] = g.expiresAt;
                j++;
            }
        }
    }

    /// @notice Files `user` can currently access through a grant (not ownership).
    function getFilesSharedWith(address user) external view returns (bytes32[] memory) {
        bytes32[] storage all = sharedWith[user];
        uint256 count;
        for (uint256 i = 0; i < all.length; i++) {
            if (_activeGrant(all[i], user)) count++;
        }
        bytes32[] memory out = new bytes32[](count);
        uint256 j;
        for (uint256 i = 0; i < all.length; i++) {
            if (_activeGrant(all[i], user)) out[j++] = all[i];
        }
        return out;
    }

    function _activeGrant(bytes32 fileId, address user) private view returns (bool) {
        return registry.exists(fileId) && registry.ownerOf(fileId) != user && _active(grants[fileId][user]);
    }

    function _active(Grant memory g) private view returns (bool) {
        return g.permission != Permission.NONE && (g.expiresAt == 0 || block.timestamp < g.expiresAt);
    }
}
