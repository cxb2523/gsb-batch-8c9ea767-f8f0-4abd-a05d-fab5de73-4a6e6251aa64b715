import mongoose from 'mongoose';

const postSchema = mongoose.Schema({
    title: String,
    message: String,
    name: String,
    creator: String,
    creatorId: String,
    tags: [String],
    // Original image uploaded by the user (base64 data url).
    selectedFile: String,
    // Browser generated, proportionally scaled JPEG (longest edge <= 480px).
    thumbnailFile: String,
    likes: { 
        type: [String], 
        default: [] 
    },
    comments: { 
        type: [String], 
        default: [] 
    },
    createdTime: {
        type: Date,
        default: new Date(),
    },
    lastestUpdateTime: {
        type: Date,
        default: new Date(),
    }
})

const PostModel = mongoose.model('PostMessage', postSchema);

export default PostModel;